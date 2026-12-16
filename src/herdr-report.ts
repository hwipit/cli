/**
 * Report a wrapped agent's state to herdr (https://herdr.dev) from the listener, for
 * the agent kinds with no hook to do it (Codex). herdr finds agents by a pane's
 * foreground process, which under tmux is the tmux client, so it shows the pane as
 * unknown; the listener already knows the state from its screen reads. Same rules as
 * the plugin's `hwip-herdr.sh`: herdr drops a report whose seq is not above the last
 * from the source, and a herdr restart (a newer socket) drops every report it held.
 */
import { spawn, spawnSync } from 'child_process';
import { statSync } from 'fs';
import { HERDR_LISTENER_REPORTED_KINDS, HERDR_SESSION_OPTIONS } from './config.js';
import { tmuxArgs } from './tmux-socket.js';

export interface HerdrReportSession {
    name: string;
    agentKind: string;
    parentName?: string;
    createdAt?: string;
    state?: string;
    agentSessionId?: string | null;
}

export interface HerdrTarget {
    pane: string;
    socket: string;
    bin: string;
}

export interface HerdrReportDeps {
    /** Every tmux session's herdr options, by session name; null when tmux could not be read. */
    targets: () => Map<string, HerdrTarget> | null;
    /** The socket's mtime in ms, or 0 when it cannot be read. */
    socketBorn: (socket: string) => number;
    run: (bin: string, socket: string, args: string[]) => void;
    nowMicros: () => number;
}

interface Sent {
    kind: string;
    target: HerdrTarget;
    state: string;
    born: number;
}

const SOURCE = 'hwip-listener';

const readTargets = (): Map<string, HerdrTarget> | null => {
    // Tab-separated, so an unset option stays an empty field.
    const fields = ['session_name', ...Object.values(HERDR_SESSION_OPTIONS)].map((f) => `#{${f}}`);
    const r = spawnSync('tmux', tmuxArgs(['list-sessions', '-F', fields.join('\t')]), {
        encoding: 'utf-8',
        timeout: 2000,
        stdio: ['ignore', 'pipe', 'ignore'],
    });
    if (r.status !== 0) return null;
    const out = new Map<string, HerdrTarget>();
    for (const line of (r.stdout ?? '').split('\n')) {
        const [name, pane, socket, bin] = line.split('\t');
        if (name && pane && socket) out.set(name, { pane, socket, bin: bin || 'herdr' });
    }
    return out;
};

const defaultDeps: HerdrReportDeps = {
    targets: readTargets,
    socketBorn: (socket) => {
        try {
            return statSync(socket).mtimeMs;
        } catch {
            return 0;
        }
    },
    run: (bin, socket, args) => {
        const child = spawn(bin, args, { env: { ...process.env, HERDR_SOCKET_PATH: socket }, stdio: 'ignore', detached: true });
        child.on('error', () => {});
        child.unref();
    },
    nowMicros: () => Date.now() * 1000,
};

/** One reporter per listener: it remembers what it sent so a sweep sends only changes. */
export const createHerdrReporter = (deps: HerdrReportDeps = defaultDeps) => {
    const sent = new Map<string, Sent>();
    let lastSeq = 0;
    const seq = (): string => {
        lastSeq = Math.max(deps.nowMicros(), lastSeq + 1);
        return String(lastSeq);
    };
    const who = (kind: string): string[] => ['--source', SOURCE, '--agent', `hwip ${kind}`];
    const release = (key: string, s: Sent): void => {
        deps.run(s.target.bin, s.target.socket, ['pane', 'release-agent', s.target.pane, ...who(s.kind), '--seq', seq()]);
        sent.delete(key);
    };

    return (sessions: ReadonlyArray<HerdrReportSession>): void => {
        const reported = sessions.filter((s) => !s.parentName && HERDR_LISTENER_REPORTED_KINDS.has(s.agentKind));
        if (reported.length === 0 && sent.size === 0) return;
        const targets = deps.targets();
        if (!targets) return;
        const live = new Set<string>();
        for (const s of reported) {
            // Name and creation time: a tmux name is a slot a new session can reuse.
            const key = `${s.name}\u{241f}${s.createdAt ?? ''}`;
            live.add(key);
            const target = targets.get(s.name);
            let last = sent.get(key);
            // Reattached from outside herdr (the wrapper cleared the options) or from
            // another herdr pane: the pane reported to before keeps the label until released.
            if (last && last.target.pane !== target?.pane) {
                release(key, last);
                last = undefined;
            }
            if (!target) continue;
            const state = s.state ?? 'unknown';
            const born = deps.socketBorn(target.socket);
            if (last && last.state === state && last.born === born) continue;
            const args = ['pane', 'report-agent', target.pane, ...who(s.agentKind), '--state', state, '--seq', seq()];
            if (s.agentSessionId) args.push('--agent-session-id', s.agentSessionId);
            deps.run(target.bin, target.socket, args);
            sent.set(key, { kind: s.agentKind, target, state, born });
        }
        for (const [key, s] of [...sent]) if (!live.has(key)) release(key, s);
    };
};
