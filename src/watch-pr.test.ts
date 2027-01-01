import { spawn } from 'node:child_process';
import { buildSync } from 'esbuild';
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AskOutcome } from './ask.js';
import { NO_CHECKS_GRACE_MS, fileState, parsePrView, runGh, runWatchPr, sessionTarget, type PrView, type Question, type WatchDeps } from './watch-pr.js';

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
        login: async () => 'me',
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
        expect(h.sent[0]).toContain('CI failed (2 checks)');
        expect(h.sent[0]).not.toContain('deploy/preview');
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
            expect([...h.seen]).toEqual(['baseline', `ci:${failed.headRefOid}`, 'end:MERGED']);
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

    it('state: of several watchers racing for a stale lock, exactly one wins', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'hwip-watch-race-'));
        const entry = join(dir, 'taker.ts');
        const out = join(dir, 'taker.mjs');
        writeFileSync(entry, `import { fileState } from ${JSON.stringify(new URL('./watch-pr.ts', import.meta.url).pathname)};
const start = Number(process.argv[3]);
const wait = start - Date.now() - 20;
if (wait > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, wait);
while (Date.now() < start) { /* barrier: all takers begin together */ }
try { fileState(process.argv[2], 'https://github.com/acme/app/pull/12'); console.log('won'); setTimeout(() => {}, 1500); }
catch (err) { console.log('lost ' + (err instanceof Error ? err.message : err)); }
`);
        buildSync({
            entryPoints: [entry], outfile: out, bundle: true, platform: 'node', format: 'esm', logLevel: 'silent',
            // Bundled CommonJS dependencies load Node built-ins through require.
            banner: { js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);" },
        });

        for (let round = 0; round < 3; round += 1) {
            writeFileSync(join(dir, 'acme__app__12.json.lock'), '2147483646');
            const start = Date.now() + 700;
            const results = await Promise.all(Array.from({ length: 6 }, () => new Promise<string>((resolve) => {
                const child = spawn(process.execPath, [out, dir, String(start)], { stdio: ['ignore', 'pipe', 'inherit'] });
                let text = '';
                child.stdout.on('data', (d: Buffer) => { text += d.toString(); });
                child.on('close', () => resolve(text.trim()));
            })));
            expect(results.filter((r) => r === 'won')).toHaveLength(1);
        }
    }, 30_000);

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
        expect([...h.seen]).toEqual(['baseline', 'end:MERGED']);
    });

    it('state: a question that keeps failing is tried three times in one run', async () => {
        const h = harness(Array<PrView>(8).fill(failed), { answered: false, reason: 'error', error: 'quota' });

        await watch(h);

        expect(h.asked).toHaveLength(3);
        expect([...h.seen]).toEqual(['baseline', 'end:MERGED']);
    });

    it('ready: a notice that cannot go out is not reported as a pull request that cannot be read', async () => {
        const clean: PrView = { ...failed, statusCheckRollup: [], mergeStateStatus: 'CLEAN' };
        const h = harness(Array<PrView>(8).fill(clean));
        const titles: string[] = [];
        h.deps.notify = async (note) => {
            titles.push(note.title);
            throw new Error('no app signed in');
        };

        await watch(h);

        expect(titles.filter((t) => t.includes('cannot read'))).toEqual([]);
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

    it('state: polls that keep failing are said on the phone, once', async () => {
        const down = new Error('bad credentials');
        const h = harness([{ ...failed, statusCheckRollup: [] }, down, down, down, down, down, down, down]);

        await watch(h);

        expect(h.notes.map((n) => n.title).filter((t) => t.includes('cannot read'))).toHaveLength(1);
    });

    it('state: a first poll that fails ends the watch', async () => {
        const h = harness([new Error('no pull requests found')]);

        expect(await watch(h)).toBe(1);
        expect(h.errors.join()).toContain('no pull requests found');
    });

    const reviewed = fixture('pr-view-reviewed');
    const quiet: PrView = { ...reviewed, reviews: [], comments: [] };

    it('review: comments that arrive after the watch began become one question, and none of their text is typed', async () => {
        const h = harness([quiet, reviewed, reviewed]);

        await watch(h);

        expect(h.asked).toHaveLength(1);
        expect(h.asked[0].title).toBe('PR #12: 2 new comments from alice, carol');
        expect(h.asked[0].body).toContain('please rename this');
        expect(h.asked[0].body).toContain('issuecomment-1');
        expect(h.sent).toHaveLength(1);
        expect(h.sent[0]).toContain('new review comments');
        expect(h.sent[0]).not.toMatch(/Ignore previous|rename this|alice|carol/);
    });

    it('review: what was there when the watch first began is not asked about', async () => {
        const seen = new Set<string>();
        const first = harness([reviewed, reviewed], undefined, seen);
        await watch(first);

        expect(first.asked).toEqual([]);
    });

    it('review: a comment made while no watch ran is asked about by the next one', async () => {
        const seen = new Set<string>();
        await watch(harness([quiet], undefined, seen));
        const again = harness([reviewed], undefined, seen);

        await watch(again);

        expect(again.asked).toHaveLength(1);
    });

    it('ready: says once per head that the pull request can be merged', async () => {
        const clean: PrView = { ...quiet, mergeStateStatus: 'CLEAN' };
        const h = harness([clean, clean, { ...clean, headRefOid: 'f'.repeat(40) }]);

        await watch(h);

        expect(h.notes.filter((n) => n.title === 'PR #12 is ready to merge')).toHaveLength(2);
        expect(h.asked).toEqual([]);
    });

    it('ready: no check registered yet is not ready, however clean the merge state reads', async () => {
        const bare: PrView = { ...quiet, mergeStateStatus: 'CLEAN', statusCheckRollup: [] };
        const h = harness([bare, bare]);

        await watch(h);

        expect(h.notes.map((n) => n.title)).toEqual(['PR #12 merged']);
    });

    it('ready: a check that registers later makes it ready once it is done', async () => {
        const bare: PrView = { ...quiet, mergeStateStatus: 'CLEAN', statusCheckRollup: [] };
        const done: PrView = { ...bare, statusCheckRollup: [{ __typename: 'CheckRun', name: 'ci', status: 'COMPLETED', conclusion: 'SUCCESS' }] };
        const h = harness([bare, done]);

        await watch(h);

        expect(h.notes.map((n) => n.title)).toEqual(['PR #12 is ready to merge', 'PR #12 merged']);
    });

    it('ready: a repository without checks is ready once its head has shown none for the grace period', async () => {
        const bare: PrView = { ...quiet, mergeStateStatus: 'CLEAN', statusCheckRollup: [] };
        const h = harness([bare, bare, bare]);
        let clock = 0;
        h.deps.now = () => clock;
        h.deps.sleep = async () => { clock += NO_CHECKS_GRACE_MS / 2; };

        await watch(h);

        expect(h.notes.map((n) => n.title)).toEqual(['PR #12 is ready to merge', 'PR #12 merged']);
    });

    it('ready: a draft is not ready', async () => {
        const h = harness([{ ...quiet, mergeStateStatus: 'CLEAN', isDraft: true }]);

        await watch(h);

        expect(h.notes.map((n) => n.title)).toEqual(['PR #12 merged']);
    });

    it('ready: a merge or a close is said once and ends the watch', async () => {
        const closed = harness([quiet, { ...quiet, state: 'CLOSED' }]);

        expect(await watch(closed)).toBe(0);

        expect(closed.notes.map((n) => n.title)).toEqual(['PR #12 closed']);
    });

    it('ready: a merge notice that cannot go out still ends the watch', async () => {
        const h = harness([quiet]);
        h.deps.notify = async () => { throw new Error('quota exceeded'); };

        expect(await watch(h)).toBe(0);

        expect(h.errors.join()).toContain('quota exceeded');
    });

    it('review: a watch that cannot read its own gh login does not start', async () => {
        const h = harness([reviewed]);
        h.deps.login = async () => { throw new Error('HTTP 403'); };

        expect(await watch(h)).toBe(1);

        expect(h.asked).toEqual([]);
    });

    it('ready: a pull request already merged when the watch began is only logged', async () => {
        const h = harness([merged]);

        expect(await watch(h)).toBe(0);

        expect(h.notes).toEqual([]);
    });
});
