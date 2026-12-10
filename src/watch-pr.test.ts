import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AskOutcome } from './ask.js';
import { fileState, parsePrView, runGh, runWatchPr, sessionTarget, type PrView, type Question, type WatchDeps } from './watch-pr.js';

const fixturePath = (name: string): string => new URL(`./fixtures/gh/${name}.json`, import.meta.url).pathname;
const fixture = (name: string): PrView => parsePrView(readFileSync(fixturePath(name), 'utf8'));
const failed = fixture('pr-view-failed');
const merged: PrView = { ...failed, state: 'MERGED', statusCheckRollup: [] };

interface Harness {
    deps: WatchDeps;
    asked: Question[];
    sent: string[];
    notes: { title: string; body: string; url: string }[];
    seen: Set<string>;
    errors: string[];
}

/** Each poll takes the next view; an Error is a failed poll. A merged view ends every script. */
const harness = (views: (PrView | Error)[], answer: AskOutcome | (() => Promise<AskOutcome>) = { answered: true, actionId: 'fix' }, seen = new Set<string>()): Harness => {
    const queue = [...views];
    const asked: Question[] = [];
    const sent: string[] = [];
    const notes: Harness['notes'] = [];
    const errors: string[] = [];
    const deps: WatchDeps = {
        view: async () => {
            const next = queue.shift() ?? merged;
            if (next instanceof Error) throw next;
            return next;
        },
        ask: async (question) => {
            asked.push(question);
            return typeof answer === 'function' ? answer() : answer;
        },
        notify: async (note) => { notes.push(note); },
        send: async (message) => { sent.push(message); },
        state: () => ({ load: () => new Set(seen), add: (keys) => keys.forEach((key) => seen.add(key)) }),
        sleep: () => new Promise((resolve) => setImmediate(resolve)),
        log: () => {},
        err: (line) => errors.push(line),
    };
    return { deps, asked, sent, notes, seen, errors };
};

const watch = (h: Harness): Promise<number> => runWatchPr({ intervalSeconds: 60 }, h.deps);

describe('watch-pr', () => {
    afterEach(() => vi.unstubAllEnvs());

    it('ci: asks once for a head with failed checks, and a fix answer is typed into the session', async () => {
        const h = harness([failed, failed]);

        expect(await watch(h)).toBe(0);

        expect(h.asked).toHaveLength(1);
        expect(h.asked[0].title).toBe('PR #12 CI failed: test, deploy/preview');
        expect(h.asked[0].body).toContain('https://deploy.example/1');
        expect(h.asked[0].actions.map((a) => a.id)).toEqual(['fix', 'ignore']);
        expect(h.sent).toHaveLength(1);
        expect(h.sent[0]).toContain('acme/app#12 at abcdef0');
        expect(h.sent[0]).toContain(failed.url);
        expect(h.sent[0]).not.toContain(failed.title);
    });

    it('ci: waits while a check is still running', async () => {
        const h = harness([fixture('pr-view-pending')]);

        await watch(h);

        expect(h.asked).toEqual([]);
    });

    it('ci: asks about a conflict with the base', async () => {
        const h = harness([{ ...failed, mergeable: 'CONFLICTING', statusCheckRollup: [] }]);

        await watch(h);

        expect(h.asked[0].title).toBe('PR #12 conflicts with its base');
        expect(h.sent).toHaveLength(1);
    });

    it('ci: an ignored question types nothing, and a typed answer goes along', async () => {
        const ignored = harness([failed], { answered: true, actionId: 'ignore' });
        const typed = harness([failed], { answered: true, value: 'only the lint one' });

        await watch(ignored);
        await watch(typed);

        expect(ignored.sent).toEqual([]);
        expect(typed.sent[0]).toContain('only the lint one');
    });

    it('ci: a conflict waits for the running checks, so one head gets one question', async () => {
        const pending = { ...fixture('pr-view-pending'), mergeable: 'CONFLICTING' };
        const h = harness([pending, { ...failed, mergeable: 'CONFLICTING' }]);

        await watch(h);

        expect(h.asked.map((q) => q.title)).toEqual(['PR #12 CI failed: test, deploy/preview, conflicts with its base']);
    });

    it('ci: a question nobody answered types nothing and is not asked again', async () => {
        for (const reason of ['timeout', 'cancelled'] as const) {
            const h = harness([failed, failed], { answered: false, reason });

            await watch(h);

            expect(h.sent).toEqual([]);
            expect(h.asked).toHaveLength(1);
            expect([...h.seen]).toEqual([`ci:${failed.headRefOid}`]);
        }
    });

    it('ci: the session it runs in is typed into only when it is an agent session', () => {
        const devices = [{ deviceId: 'd1', agentSessions: [{ name: 'claude-app-1' }] }];

        expect(sessionTarget(devices, undefined, 'd1:claude-app-1')).toBe('d1:claude-app-1');
        expect(sessionTarget(devices, undefined, 'd1:scratch')).toBeUndefined();
        expect(sessionTarget(devices, undefined, undefined)).toBeUndefined();
        expect(() => sessionTarget(devices, 'nope', undefined)).toThrow('unknown target');
    });

    it('ci: without a session it notifies instead of asking', async () => {
        const h = harness([failed]);
        h.deps.send = null;

        await watch(h);

        expect(h.asked).toEqual([]);
        expect(h.notes.map((n) => n.title)).toContain('PR #12 CI failed: test, deploy/preview');
    });

    it('ci: a message that could not be typed is said on the phone', async () => {
        const h = harness([failed]);
        h.deps.send = async () => { throw new Error('target is offline'); };

        await watch(h);

        expect(h.notes.map((n) => n.body).join('\n')).toContain('target is offline');
    });

    it('ci: a check name cannot break out of its line', async () => {
        const evil = { ...failed, statusCheckRollup: [{ ...failed.statusCheckRollup[0], name: 'x\n\x1b[2Jrm -rf' }] };
        const h = harness([evil]);

        await watch(h);

        expect(h.sent[0]).not.toMatch(/[\x00-\x1f]/);
    });

    it('ci: a hint gh prints on stderr stays out of the JSON', async () => {
        const bin = mkdtempSync(join(tmpdir(), 'hwip-gh-'));
        const gh = join(bin, 'gh');
        writeFileSync(gh, `#!/bin/sh\necho 'hint: wait for changes with gh event listen' >&2\ncat '${fixturePath('pr-view-failed')}'\n`);
        chmodSync(gh, 0o755);
        vi.stubEnv('PATH', `${bin}${delimiter}${process.env.PATH}`);

        expect(parsePrView(await runGh(['pr', 'view'])).number).toBe(12);
    });

    it('state: kept on disk, and held by one watcher at a time', () => {
        const dir = mkdtempSync(join(tmpdir(), 'hwip-watch-'));

        // The parent process is alive and is not this one.
        fileState(dir, failed.url, process.ppid).add(['ci:abc']);
        expect(() => fileState(dir, failed.url)).toThrow(`already watched by process ${process.ppid}`);

        const other = fileState(dir, 'https://github.com/acme/app/pull/13');
        other.add(['ci:def']);
        expect([...other.load()]).toEqual(['ci:def']);
        // A lock whose process is gone is taken over.
        writeFileSync(join(dir, 'acme__app__12.json.lock'), '2147483646');
        expect([...fileState(dir, failed.url).load()]).toEqual(['ci:abc']);
    });

    it('state: an answered event is not asked again by the next watch', async () => {
        const seen = new Set<string>();
        await watch(harness([failed], undefined, seen));
        const again = harness([failed], undefined, seen);

        await watch(again);

        expect(again.asked).toEqual([]);
    });

    it('state: a question that could not go up is asked again', async () => {
        const h = harness([failed, failed, failed], { answered: false, reason: 'error', error: 'offline' });

        await watch(h);

        expect(h.asked.length).toBeGreaterThan(1);
        expect(h.seen.size).toBe(0);
    });

    it('state: polling goes on while a question waits, and a new head is asked about', async () => {
        const h = harness([failed, { ...failed, headRefOid: 'f'.repeat(40) }], () => new Promise<AskOutcome>(() => {}));

        expect(await watch(h)).toBe(0);

        expect(h.asked).toHaveLength(2);
    });

    it('state: a poll that fails after the first is logged and tried again', async () => {
        const h = harness([{ ...failed, statusCheckRollup: [] }, new Error('rate limited'), failed]);

        expect(await watch(h)).toBe(0);

        expect(h.errors.join()).toContain('rate limited');
        expect(h.asked).toHaveLength(1);
    });

    it('state: a first poll that fails ends the watch', async () => {
        const h = harness([new Error('no pull requests found')]);

        expect(await watch(h)).toBe(1);
        expect(h.errors.join()).toContain('no pull requests found');
    });
});
