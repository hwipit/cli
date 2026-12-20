/**
 * Runs the tmux session inventory on a worker thread so the daemon's event
 * loop stays free while `tmux` child processes are waited on.
 *
 * Why a thread and not async spawns: the inventory is a chain of synchronous
 * `spawnSync` calls — one `list-sessions` plus `display-message` and
 * `capture-pane` per session — and with 15 sessions a single sweep was measured
 * at 3s on the main thread (57% of daemon wall time, measured 2026-08-26).
 * Every one of those seconds the WebSocket was neither read nor written, so
 * stream subscribes arrived late, frames left late, pongs were missed and leases
 * lapsed. Moving the same synchronous code onto a worker keeps every tmux call
 * exactly as it was — including the tests that stub `spawnSync` — and only
 * changes which thread waits.
 *
 * The worker is optional. A worker that fails before it has ever answered
 * (missing file, module error, immediate exit) is given up on: pending and
 * future sweeps run in-thread as before, so a broken worker degrades to the old
 * behaviour instead of an empty session list. A worker that dies after having
 * worked is treated as transient — that sweep fails (the caller skips the
 * cycle) and the next `collect()` starts a fresh one.
 *
 * A worker we killed ourselves is neither. `terminate()` (on timeout, on close)
 * exits with code 1, indistinguishable from a crash, so the exit code cannot be
 * read — what separates the two is whether that worker still owed an answer,
 * which is why `Live` carries its own `owed` ids rather than sharing `pending`.
 * Getting this wrong is expensive in one direction only: a timeout misread as
 * "died before ever answering" is permanent, and it fires exactly when the host
 * is slow enough for a sweep to overrun, which is when the offload matters most.
 */
import { join } from 'path';
import { Worker } from 'worker_threads';
import type { CollectResult } from './listener.js';

export interface InventoryReply {
    id: number;
    result?: CollectResult;
    error?: string;
}

export interface InventoryOffload {
    /** Resolve one inventory sweep. Rejects when a working worker fails mid-sweep. */
    collect: () => Promise<CollectResult>;
    /** Stop the worker. Safe to call more than once. */
    close: () => void;
}

/** Longer than any sane sweep (measured ~3s at 15 sessions), shorter than the
 *  run of cycles a stuck worker would otherwise cost: the caller gates sweeps
 *  one-at-a-time, so this bounds how long a hang can hold the inventory. */
export const COLLECT_TIMEOUT_MS = 20_000;

// A slow host can repeatedly lose all progress to the cold worker timeout.
// Give the worker longer without moving blocking tmux calls onto the socket
// thread. A wedged sweep still has a deadline (two minutes by default).
export const MAX_CONSECUTIVE_TIMEOUTS = 3;
const SLOW_HOST_WINDOW_MS = 5 * 60_000;
const SLOW_HOST_FACTOR = 6;

/**
 * A live worker and the sweep ids it still owes an answer for.
 *
 * The pairing is the point: `pending` is keyed by id across every worker this
 * offload has ever spawned, so it cannot answer "is THIS worker's exit a
 * failure?" — only what this worker itself was handed can.
 */
interface Live {
    w: Worker;
    owed: Set<number>;
    sweep?: Promise<CollectResult>;
}

interface Pending {
    resolve: (v: CollectResult) => void;
    reject: (e: Error) => void;
    timer: NodeJS.Timeout;
}

export const startInventoryOffload = (
    inThread: () => CollectResult,
    log: (msg: string) => void,
    workerPath: string = join(__dirname, 'inventory-worker.js'),
    /** Overridable so a test can exercise the timeout path without waiting 20s. */
    timeoutMs: number = COLLECT_TIMEOUT_MS,
    /** Overridable for the same reason as `timeoutMs`. */
    cooldownMs: number = SLOW_HOST_WINDOW_MS,
): InventoryOffload => {
    let worker: Live | null = null;
    let closed = false;
    /** Set once a worker has answered; a failure before that is not transient. */
    let everReplied = false;
    /** Set when workers are given up on for good — a worker that never worked. */
    let inThreadOnly = false;
    /** Deadline for using the longer worker timeout. */
    let slowUntil = 0;
    let nextId = 0;
    /** Timed-out sweeps since the last answered one. */
    let consecutiveTimeouts = 0;
    const pending = new Map<number, Pending>();

    const settleAll = (outcome: (p: Pending) => void): void => {
        for (const [id, p] of pending) {
            clearTimeout(p.timer);
            pending.delete(id);
            outcome(p);
        }
    };

    const onFailure = (what: string): void => {
        if (closed) return settleAll((p) => p.reject(new Error('inventory offload closed')));
        if (everReplied) return settleAll((p) => p.reject(new Error(what)));
        inThreadOnly = true;
        log(`! ${what} before its first sweep — running the inventory in-thread from now on`);
        settleAll((p) => {
            try {
                p.resolve(inThread());
            } catch (err) {
                p.reject(err instanceof Error ? err : new Error(String(err)));
            }
        });
    };

    const spawn = (): Live => {
        const w = new Worker(workerPath);
        // Never keep the process alive on the worker's account: the daemon's
        // own socket and timers decide when it exits.
        w.unref();
        const live: Live = { w, owed: new Set<number>() };
        w.on('message', (msg: InventoryReply) => {
            live.owed.delete(msg.id);
            const p = pending.get(msg.id);
            if (!p) return;
            pending.delete(msg.id);
            clearTimeout(p.timer);
            everReplied = true;
            consecutiveTimeouts = 0;
            if (msg.error !== undefined) p.reject(new Error(msg.error));
            else p.resolve(msg.result as CollectResult);
        });
        w.on('error', (err) => {
            if (worker !== live) return; // A retired worker cannot fail its replacement.
            worker = null;
            // Reported here, so the exit that follows is this same death and not
            // a second one. An id leaves `owed` the moment its sweep is settled,
            // whatever settled it — that is the invariant the exit handler reads.
            live.owed.clear();
            onFailure(`inventory worker error (${err instanceof Error ? err.message : String(err)})`);
        });
        w.on('exit', (code) => {
            if (worker === live) worker = null;
            // Did THIS worker still owe an answer? `terminate()` exits with code
            // 1 exactly like a crash, so the code says nothing; what separates a
            // death we caused from one we did not is whether the sweep it was
            // holding had already been settled. Asking the shared `pending` map
            // instead judged a terminated worker against the NEXT worker's sweep
            // — the timeout path nulls `worker`, so the following poll spawns a
            // replacement and registers its id a second before this event lands.
            // A routine timeout then read as "died before ever answering", which
            // is permanent: `everReplied` is false, so the offload never
            // recovers for the life of the daemon.
            if (live.owed.size > 0) onFailure(`inventory worker exited (${code})`);
        });
        return live;
    };

    const collect = (): Promise<CollectResult> => {
        if (closed || inThreadOnly) return Promise.resolve(inThread());
        // The poll guard belongs to one socket. A reconnect can arrive while
        // its predecessor is still waiting. Share that sweep and its deadline.
        if (worker?.sweep) return worker.sweep;
        if (slowUntil > 0 && Date.now() >= slowUntil) {
            slowUntil = 0;
            // A single failed probe restores the longer budget.
            consecutiveTimeouts = MAX_CONSECUTIVE_TIMEOUTS - 1;
            log('inventory: trying the normal worker timeout again');
        }
        const budgetMs = slowUntil > 0 ? timeoutMs * SLOW_HOST_FACTOR : timeoutMs;
        worker ??= spawn();
        const live = worker;
        const id = ++nextId;
        live.sweep = new Promise<CollectResult>((resolve, reject) => {
            const timer = setTimeout(() => {
                pending.delete(id);
                // Settled here, so the terminate below is a death we caused and
                // this worker's exit must not be reported as a failure.
                live.owed.delete(id);
                consecutiveTimeouts += 1;
                if (consecutiveTimeouts >= MAX_CONSECUTIVE_TIMEOUTS && !inThreadOnly && slowUntil === 0) {
                    slowUntil = Date.now() + cooldownMs;
                    const held = cooldownMs >= 60_000 ? `${Math.round(cooldownMs / 60_000)} min` : `${Math.round(cooldownMs / 1_000)}s`;
                    log(`! inventory sweep timed out ${consecutiveTimeouts}× in a row — extended worker timeout for ${held}`);
                }
                reject(new Error(`inventory sweep exceeded ${budgetMs / 1000}s`));
                // A stuck worker is not coming back; the next call spawns a fresh one.
                if (worker === live) worker = null;
                void live.w.terminate();
            }, budgetMs);
            timer.unref();
            pending.set(id, { resolve, reject, timer });
            live.owed.add(id);
            live.w.postMessage(id);
        }).finally(() => { live.sweep = undefined; });
        return live.sweep;
    };

    const close = (): void => {
        closed = true;
        settleAll((p) => p.reject(new Error('inventory offload closed')));
        const live = worker;
        worker = null;
        if (!live) return;
        // Settled above; clear what it owed for the same reason the timeout does.
        live.owed.clear();
        void live.w.terminate();
    };

    return { collect, close };
};
