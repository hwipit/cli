import { describe, expect, it } from 'vitest';
import { createHerdrReporter, type HerdrReportSession, type HerdrTarget } from './herdr-report.js';

const PANE: HerdrTarget = { pane: 'w1:p1', socket: '/tmp/herdr.sock', bin: '/bin/herdr' };

const setup = (targets: Map<string, HerdrTarget> | null = new Map([['hwip-app', PANE]])) => {
    const calls: string[][] = [];
    let born = 1;
    let now = 1_000;
    let tmuxReads = 0;
    const deps = {
        targets: () => {
            tmuxReads++;
            return targets;
        },
        socketBorn: () => born,
        run: (_bin: string, _socket: string, args: string[]) => calls.push(args),
        nowMicros: () => now,
    };
    return {
        report: createHerdrReporter(deps),
        calls,
        restartHerdr: () => (born += 1),
        tick: () => (now += 1),
        tmuxReads: () => tmuxReads,
    };
};

const codex = (state: string, extra: Partial<HerdrReportSession> = {}): HerdrReportSession =>
    ({ name: 'hwip-app', agentKind: 'codex', createdAt: 't0', state, agentSessionId: 'sess-1', ...extra });

const verb = (args: string[]) => (args.includes('--state') ? `${args[1]} ${args[args.indexOf('--state') + 1]}` : args[1]!);

describe('herdr reports from the listener', () => {
    it('reports a codex approval prompt as blocked, once per transition', () => {
        const h = setup();
        h.report([codex('working')]);
        h.report([codex('working')]);
        h.report([codex('blocked')]);
        h.report([codex('blocked')]);
        h.report([codex('working')]);

        expect(h.calls.map(verb)).toEqual(['report-agent working', 'report-agent blocked', 'report-agent working']);
        expect(h.calls[0]).toEqual([
            'pane', 'report-agent', 'w1:p1', '--source', 'hwip-listener', '--agent', 'hwip codex',
            '--state', 'working', '--seq', '1000', '--agent-session-id', 'sess-1',
        ]);
    });

    it('sends the same state again after herdr restarted', () => {
        const h = setup();
        h.report([codex('idle')]);
        h.restartHerdr();
        h.report([codex('idle')]);

        expect(h.calls.map(verb)).toEqual(['report-agent idle', 'report-agent idle']);
    });

    it('keeps seq growing even when the clock does not', () => {
        const h = setup();
        h.report([codex('idle')]);
        h.report([codex('working')]);
        h.tick();
        h.report([codex('blocked')]);

        expect(h.calls.map((a) => a[a.indexOf('--seq') + 1])).toEqual(['1000', '1001', '1002']);
    });

    it('releases the pane when the session leaves the inventory', () => {
        const h = setup();
        h.report([codex('idle')]);
        h.report([]);
        h.report([]);

        expect(h.calls.map(verb)).toEqual(['report-agent idle', 'release-agent']);
        expect(h.calls[1]).toContain('w1:p1');
    });

    it('treats a new session in the same tmux name as a new agent', () => {
        const h = setup();
        h.report([codex('idle')]);
        h.report([codex('idle', { createdAt: 't1' })]);

        expect(h.calls.map(verb)).toEqual(['report-agent idle', 'report-agent idle', 'release-agent']);
    });

    it('releases the old pane and reports to the new one after a reattach from another herdr pane', () => {
        const targets = new Map([['hwip-app', PANE]]);
        const h = setup(targets);
        h.report([codex('idle')]);
        targets.set('hwip-app', { ...PANE, pane: 'w2:p3' });
        h.report([codex('idle')]);

        expect(h.calls.map((a) => `${verb(a)} ${a[2]}`)).toEqual(['report-agent idle w1:p1', 'release-agent w1:p1', 'report-agent idle w2:p3']);
    });

    it('releases when a reattach from outside herdr cleared the options', () => {
        const targets = new Map([['hwip-app', PANE]]);
        const h = setup(targets);
        h.report([codex('idle')]);
        targets.clear();
        h.report([codex('working')]);

        expect(h.calls.map(verb)).toEqual(['report-agent idle', 'release-agent']);
    });

    it('leaves Claude Code, pi and subagent panes alone, without reading tmux', () => {
        const h = setup();
        h.report([
            codex('idle', { agentKind: 'claude' }),
            codex('idle', { agentKind: 'pi' }),
            codex('idle', { name: 'hwip-app.4', parentName: 'hwip-app' }),
        ]);

        expect(h.calls).toEqual([]);
        expect(h.tmuxReads()).toBe(0);
    });

    it('sends nothing for a session not attached from herdr', () => {
        const h = setup(new Map());
        h.report([codex('blocked')]);

        expect(h.calls).toEqual([]);
    });

    it('sends nothing, and forgets nothing, when tmux cannot be read', () => {
        const h = setup(null);
        h.report([codex('blocked')]);

        expect(h.calls).toEqual([]);
    });
});
