/**
 * Starting a finished session again, from the phone.
 *
 * This is the one remote path that creates a process rather than typing into
 * one, so the shape of the request matters more than usual: it carries a
 * session NAME and nothing else. Where to start, and what to start, come from
 * the registry this machine wrote while the session was alive. A phone — or a
 * relay posing as one — cannot name a directory, a command, or an argument.
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { describe, expect, it, beforeAll, beforeEach, afterEach, vi } from 'vitest';
import { v2Party } from '../tests/helpers/seal.js';
import { trustEveryKey } from '../tests/helpers/trust.js';

const FIELD_SEP = '␟';
/** tmux sessions that exist right now. */
let liveSessions: string[] = [];
let tmuxCalls: string[][] = [];
/** The PATH each new-session call handed tmux: the started agent inherits it. */
let newSessionPaths: Array<string | undefined> = [];
let newSessionFails = false;
/** Sessions `hwip sh` marked (`@hwip_shell` naming itself). */
let markedShells = new Set<string>();

const fakeTmux = (args: readonly string[]) => {
    const a = args[0] === '-S' ? args.slice(2) : args;
    tmuxCalls.push([...a]);
    // New enough for `new-session -e`, which carries the renderer env a started agent gets.
    if (a[0] === '-V') return { status: 0, stdout: 'tmux 3.5a\n', stderr: '' };
    if (a[0] === 'list-panes') {
        const rows = liveSessions
            .map((n, i) => [n, '0', '1700000000', '1700000000', '0', '0', `%${i}`, 'node', 'claude', '/tmp/proj', '1234', '', '', '', ''].join(FIELD_SEP))
            .join('\n');
        return { status: 0, stdout: rows + '\n', stderr: '' };
    }
    if (a[0] === 'list-sessions') {
        // The `-F` form is the liveness question; the bare one is socket discovery.
        if (a.includes('-F')) return { status: 0, stdout: liveSessions.join('\n'), stderr: '' };
        return { status: 0, stdout: '', stderr: '' };
    }
    if (a[0] === 'new-session') {
        if (newSessionFails) return { status: 1, stdout: '', stderr: 'no server' };
        // A started session is live from then on, as it is in tmux.
        liveSessions.push(a[a.indexOf('-s') + 1]);
        return { status: 0, stdout: '', stderr: '' };
    }
    if (a[0] === 'display-message') {
        const target = a[a.indexOf('-t') + 1];
        const session = liveSessions[Number(target.slice(1))] ?? target;
        if (a[4]?.includes('#{session_name}')) return { status: 0, stdout: ['node', session, ''].join(FIELD_SEP), stderr: '' };
        if (a[4] === '#{pane_current_command}') return { status: 0, stdout: 'node', stderr: '' };
        return { status: 0, stdout: ['node', 'claude', '/tmp/proj', '1234', ''].join(FIELD_SEP), stderr: '' };
    }
    if (a[0] === 'new' && a.includes('-d')) {
        // `hwip sh --detach`: created, then marked by the `set-option` chained after it.
        const name = a[a.indexOf('-s') + 1];
        liveSessions.push(name);
        if (a.includes('@hwip_shell')) markedShells.add(name);
        return { status: 0, stdout: '', stderr: '' };
    }
    if (a[0] === 'has-session') return { status: liveSessions.includes(a[a.indexOf('-t') + 1].replace(/^=/, '')) ? 0 : 1, stdout: '', stderr: '' };
    if (a[0] === 'show-options') {
        const name = a[a.indexOf('-t') + 1].replace(/^=/, '').replace(/:$/, '');
        return { status: 0, stdout: markedShells.has(name) ? `${name}\n` : '', stderr: '' };
    }
    if (a[0] === 'capture-pane') return { status: 0, stdout: 'idle pane\n', stderr: '' };
    return { status: 1, stdout: '', stderr: '' };
};

vi.mock('child_process', async (importOriginal) => {
    const actual = await importOriginal<typeof import('child_process')>();
    return {
        ...actual,
        spawnSync: (cmd: string, args?: readonly string[], opts?: { env?: NodeJS.ProcessEnv }) => {
            if (cmd !== 'tmux') return { status: 1, stdout: '', stderr: '' };
            if ((args ?? []).includes('new-session')) newSessionPaths.push(opts?.env?.PATH);
            return fakeTmux(args ?? []);
        },
    };
});

const TMP = mkdtempSync(join(tmpdir(), 'hwip-resume-'));
process.env.HOME = TMP;
// A value the listener's own env sets wins (wrapper `agentLaunchEnv`): keep a developer's shell out of the argv below.
delete process.env.CLAUDE_CODE_DISABLE_ALTERNATE_SCREEN;
process.env.XDG_STATE_HOME = join(TMP, 'state');
/** A directory that really exists — the recorded cwd has to still be there. */
const PROJECT_DIR = join(TMP, 'work', 'api');
mkdirSync(PROJECT_DIR, { recursive: true });

const { handleSessionResumeRequest, computeListenerDeviceId, setSubscriberTrust, checkRateLimit, SUBMIT_COST } = await import('./listener.js');
const { initDeviceCrypto, getDevicePublicKey } = await import('./crypto.js');
const { rememberSessions } = await import('./session-registry.js');
const { claudeProjectDirName, REMOTE_AGENTS } = await import('./remote-agents.js');
const { rememberAgentDir } = await import('./agent-dirs.js');

describe('agent.session.resume.request — starting a session that ended', () => {
    const device = computeListenerDeviceId();
    let sent: Array<Record<string, unknown>>;
    const send = (data: Record<string, unknown>) => { sent.push(data); };

    const request = (over: Record<string, unknown> = {}) => ({
        subtype: 'agent.session.resume.request',
        targetDeviceId: device,
        sessionName: 'hwip-api',
        requestId: 'r1',
        ...over,
    });

    const ask = (over: Record<string, unknown> = {}) => {
        const claimed = handleSessionResumeRequest(request(over), send);
        return { claimed, reply: sent.at(-1) };
    };

    /** What the daemon remembered while the session was running. */
    const remember = (over: Record<string, unknown> = {}) =>
        rememberSessions([
            { name: 'hwip-api', cwd: PROJECT_DIR, agentKind: 'claude', project: 'api', ...over },
        ]);

    const newSessions = () => tmuxCalls.filter((c) => c[0] === 'new-session');

    beforeEach(() => {
        vi.spyOn(console, 'log').mockImplementation(() => {});
        tmuxCalls = [];
        sent = [];
        liveSessions = [];
        newSessionFails = false;
        rmSync(join(TMP, 'state'), { recursive: true, force: true });
    });
    afterEach(() => vi.restoreAllMocks());

    describe('routing', () => {
        it('does not claim other ephemeral traffic', () => {
            expect(handleSessionResumeRequest({ subtype: 'clipboard' }, send)).toBe(false);
            expect(handleSessionResumeRequest({}, send)).toBe(false);
            expect(sent).toEqual([]);
        });

        it('ignores a request addressed to another machine', () => {
            remember();
            expect(ask({ targetDeviceId: 'dev_someone_else' }).claimed).toBe(false);
            expect(newSessions()).toEqual([]);
        });

        it('ignores a request with no requestId or no session', () => {
            expect(ask({ requestId: undefined }).claimed).toBe(false);
            expect(ask({ sessionName: undefined }).claimed).toBe(false);
        });
    });

    describe('what it will start', () => {
        it('starts the recorded agent in the recorded directory, detached', () => {
            remember();

            const { reply } = ask();

            expect(newSessions()).toEqual([
                ['new-session', '-d', '-s', 'hwip-api', '-e', 'CLAUDE_CODE_DISABLE_ALTERNATE_SCREEN=1', '-c', PROJECT_DIR, 'claude'],
            ]);
            expect(reply).toMatchObject({
                subtype: 'agent.session.resume.result',
                requestId: 'r1',
                sessionName: 'hwip-api',
                resumed: true,
            });
        });

        // The listener runs as a login service whose PATH has none of the agent
        // directories, and tmux hands the new pane the PATH of the client that
        // asked for it: without the directories the shell found agents in, the
        // agent is not found and the session ends as soon as it starts.
        it('starts the agent with the directories the shell found agents in', () => {
            newSessionPaths = [];
            rememberAgentDir('/opt/agents/bin/claude');
            remember();

            ask();

            expect(newSessionPaths).toHaveLength(1);
            expect(newSessionPaths[0]?.split(':')).toContain('/opt/agents/bin');
        });

        // A labelled or worktree session lived with sidecar options; a fresh
        // tmux session has none, so without them it would come back in a card of its own.
        it('puts the recorded project and label back on a labelled session', () => {
            remember({ name: 'hwip-api', project: 'api-main', label: 'api' });

            ask();

            expect(newSessions()).toEqual([
                ['new-session', '-d', '-s', 'hwip-api', '-e', 'CLAUDE_CODE_DISABLE_ALTERNATE_SCREEN=1', '-c', PROJECT_DIR, 'claude',
                    ';', 'set-option', '@hwip_project', 'api-main', ';', 'set-option', '@hwip_session_label', 'api'],
            ]);
        });

        // The registry IS the whitelist. A name this machine never wrote down
        // has no directory and no binary attached to it, and the daemon has
        // nothing else to fall back on — which is the point.
        it('refuses a session it never saw run', () => {
            remember();

            const { reply } = ask({ sessionName: 'hwip-not-mine' });

            expect(reply?.error).toBe('unknown_session');
            expect(newSessions()).toEqual([]);
        });

        it('refuses when the recorded directory is gone', () => {
            rememberSessions([
                { name: 'hwip-api', cwd: join(TMP, 'work', 'deleted'), agentKind: 'claude' },
            ]);

            const { reply } = ask();

            expect(reply?.error).toBe('missing_directory');
            expect(newSessions()).toEqual([]);
        });

        // agentKind is a wire enum that outlives installs: a record written by
        // a newer build, or for an agent since removed from the table, must not
        // become a command guess.
        it('refuses an agent kind it cannot resolve to a known binary', () => {
            remember({ agentKind: 'some-future-agent' });

            const { reply } = ask();

            expect(reply?.error).toBe('unknown_agent');
            expect(newSessions()).toEqual([]);
        });

        it('refuses a session that is already running', () => {
            remember();
            liveSessions = ['hwip-api'];

            const { reply } = ask();

            expect(reply?.error).toBe('already_running');
            expect(newSessions()).toEqual([]);
        });

        it('reports a tmux that refused to start it', () => {
            remember();
            newSessionFails = true;

            const { reply } = ask();

            expect(reply?.error).toBe('start_failed');
            expect(reply?.resumed).toBeUndefined();
        });
    });

    // Starting a process is the most expensive thing the phone can ask for, so
    // it is charged against the same per-session budget as an injected command
    // — a flood cannot be laundered through the cheaper path either way.
    it('refuses once the session budget is spent', async () => {
        const { checkRateLimit } = await import('./listener.js');
        remember();
        for (let i = 0; i < 40; i++) checkRateLimit('hwip-api', undefined, 4);

        const { reply } = ask();

        expect(reply?.error).toBe('rate_limited');
        expect(newSessions()).toEqual([]);
    });
});

/**
 * Which run of the slot to start. A tmux name can hold a run per agent, so the
 * phone names the row it tapped — and a name it cannot match is refused rather
 * than answered with something else.
 */
describe('agent.session.resume.request — naming the run', () => {
    const device = computeListenerDeviceId();
    let sent: Array<Record<string, unknown>>;
    const send = (data: Record<string, unknown>) => { sent.push(data); };
    const ask = (over: Record<string, unknown> = {}) => {
        handleSessionResumeRequest(
            { subtype: 'agent.session.resume.request', targetDeviceId: device,
              sessionName: 'hwip-run', requestId: 'r1', ...over },
            send,
        );
        return sent.at(-1);
    };
    const newSessions = () => tmuxCalls.filter((c) => c[0] === 'new-session');

    beforeEach(() => {
        vi.spyOn(console, 'log').mockImplementation(() => {});
        tmuxCalls = [];
        sent = [];
        liveSessions = [];
        newSessionFails = false;
        rmSync(join(TMP, 'state'), { recursive: true, force: true });
        // A name of its own: the per-session rate bucket lives for the module,
        // and an earlier test in this file spends `hwip-api`'s.
        rememberSessions([{ name: 'hwip-run', cwd: PROJECT_DIR, agentKind: 'pi', project: 'api' }], Date.now() - 2_000);
        rememberSessions([{ name: 'hwip-run', cwd: PROJECT_DIR, agentKind: 'claude', project: 'api' }], Date.now() - 1_000);
    });
    afterEach(() => vi.restoreAllMocks());

    it('starts the run the request names, not the newest one', () => {
        const reply = ask({ agentKind: 'pi' });

        expect(reply).toMatchObject({ resumed: true });
        expect(newSessions()[0]?.slice(-3)).toEqual(['pi', '--tui-mode', 'regular']);
    });

    it('refuses a named agent this machine has no record of', () => {
        // Falling back to the newest run here would start claude for a phone
        // that asked for pi — the silent wrong-agent start this path exists to
        // remove. The record can go (TTL, deletion, the row cap) while the
        // phone still shows the row.
        const reply = ask({ agentKind: 'codex' });

        expect(reply?.error).toBe('unknown_session');
        expect(newSessions()).toEqual([]);
    });

    it('starts the newest run when the request names no agent', () => {
        const reply = ask();

        expect(reply).toMatchObject({ resumed: true });
        expect(newSessions()[0]?.at(-1)).toBe('claude');
    });
});

/**
 * Resuming means the conversation, not just the binary. The id comes from the
 * registry — what the sweep read off the live pane — and reaches argv only as
 * a value the agent's own flag takes, after it has been checked to be an id.
 */
describe('agent.session.resume.request — the conversation it last had', () => {
    const device = computeListenerDeviceId();
    const CLAUDE_ID = '0b5f3c8e-1d2a-4c6b-9e7f-123456789abc';
    let sent: Array<Record<string, unknown>>;
    const send = (data: Record<string, unknown>) => { sent.push(data); };
    const ask = () => {
        handleSessionResumeRequest(
            { subtype: 'agent.session.resume.request', targetDeviceId: device,
              sessionName: 'hwip-conv', requestId: 'r1' },
            send,
        );
        return sent.at(-1);
    };
    const remember = (agentKind: string, agentSessionId: string | null) =>
        rememberSessions([{ name: 'hwip-conv', cwd: PROJECT_DIR, agentKind, agentSessionId }]);
    /** What follows `-c <cwd>` in the one new-session call. */
    const launched = () => {
        const call = tmuxCalls.find((c) => c[0] === 'new-session') ?? [];
        return call.slice(call.indexOf('-c') + 2);
    };
    const claudeTranscript = (id: string) => {
        const dir = join(TMP, '.claude', 'projects', claudeProjectDirName(PROJECT_DIR));
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, `${id}.jsonl`), '{}\n');
    };

    beforeEach(() => {
        vi.spyOn(console, 'log').mockImplementation(() => {});
        tmuxCalls = [];
        sent = [];
        liveSessions = [];
        newSessionFails = false;
        rmSync(join(TMP, 'state'), { recursive: true, force: true });
        rmSync(join(TMP, '.claude'), { recursive: true, force: true });
    });
    afterEach(() => vi.restoreAllMocks());

    it('resumes the claude conversation the session last had', () => {
        claudeTranscript(CLAUDE_ID);
        remember('claude', CLAUDE_ID);

        expect(ask()).toMatchObject({ resumed: true });
        expect(launched()).toEqual(['claude', '--resume', CLAUDE_ID]);
    });

    it('resumes the opencode conversation the session last had', () => {
        remember('opencode', 'ses_3f2a1b');

        expect(ask()).toMatchObject({ resumed: true });
        expect(launched()).toEqual(['opencode', '--session', 'ses_3f2a1b']);
    });

    it('starts a fresh conversation when none was recorded', () => {
        remember('claude', null);

        expect(ask()).toMatchObject({ resumed: true });
        expect(launched()).toEqual(['claude']);
    });

    it('starts a fresh conversation for an agent with no resume flag', () => {
        remember('pi', 'some-id');

        expect(ask()).toMatchObject({ resumed: true });
        expect(launched()).toEqual(['pi', '--tui-mode', 'regular']);
    });

    it('never puts a recorded conversation that is not an id into argv', () => {
        // The registry is a file on disk; a value starting with `-` would be
        // read by the agent as an option, not as the id its flag expects.
        for (const bad of ['-x', '--dangerously-skip-permissions', 'a b', 'x'.repeat(129)]) {
            tmuxCalls = [];
            liveSessions = [];
            rmSync(join(TMP, 'state'), { recursive: true, force: true });
            remember('opencode', bad);

            ask();
            expect(launched()).toEqual(['opencode']);
        }
    });

    it('takes claude’s conversation from the pane’s process, never the newest in its folder', () => {
        // The report may guess the newest transcript in the folder; that guess
        // can be another `claude` in the same directory, so a resume never gets it.
        claudeTranscript(CLAUDE_ID);
        const claude = REMOTE_AGENTS.find((a) => a.kind === 'claude')!;

        expect(claude.resolveSessionId?.(PROJECT_DIR)).toBe(CLAUDE_ID);
        expect(claude.resolveResumeId?.(PROJECT_DIR)).toBeNull();
    });

    it('starts claude fresh when the conversation is no longer on disk', () => {
        // `claude --resume <id>` with no such conversation exits at once — a
        // session reported resumed that is already gone.
        remember('claude', CLAUDE_ID);

        expect(ask()).toMatchObject({ resumed: true });
        expect(launched()).toEqual(['claude']);
    });
});

/**
 * A run, not just a name: the earlier-runs fold lists each run of a name, and
 * starting one of them again means that run's conversation (docs/session-runs.md
 * Q41–Q46). The run id only selects among runs this machine recorded.
 */
describe('agent.session.resume.request — the run it names', () => {
    const device = computeListenerDeviceId();
    const OLD = '1b5f3c8e-1d2a-4c6b-9e7f-123456789abc';
    const NEW = '2c6f3c8e-1d2a-4c6b-9e7f-123456789abc';
    const THIRD = '3d6f3c8e-1d2a-4c6b-9e7f-123456789abc';
    let sent: Array<Record<string, unknown>>;
    const send = (data: Record<string, unknown>) => { sent.push(data); };
    const ask = (fields: Record<string, unknown>) => {
        handleSessionResumeRequest(
            { subtype: 'agent.session.resume.request', targetDeviceId: device,
              sessionName: 'hwip-runs', agentKind: 'claude', requestId: 'r1', ...fields },
            send,
        );
        return sent.at(-1);
    };
    const launched = () => {
        const call = tmuxCalls.find((c) => c[0] === 'new-session') ?? [];
        return call.slice(call.indexOf('-c') + 2);
    };
    const claudeTranscript = (id: string) => {
        const dir = join(TMP, '.claude', 'projects', claudeProjectDirName(PROJECT_DIR));
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, `${id}.jsonl`), '{}\n');
    };

    beforeEach(() => {
        vi.spyOn(console, 'log').mockImplementation(() => {});
        tmuxCalls = [];
        sent = [];
        liveSessions = [];
        newSessionFails = false;
        rmSync(join(TMP, 'state'), { recursive: true, force: true });
        rmSync(join(TMP, '.claude'), { recursive: true, force: true });
        claudeTranscript(OLD);
        claudeTranscript(NEW);
        claudeTranscript(THIRD);
        const t0 = Date.now() - 60_000;
        rememberSessions([{ name: 'hwip-runs', cwd: PROJECT_DIR, agentKind: 'claude', runId: '1785542400', agentSessionId: OLD }], t0);
        rememberSessions([{ name: 'hwip-runs', cwd: PROJECT_DIR, agentKind: 'claude', runId: '1785546000', agentSessionId: NEW }], t0 + 1000);
    });
    afterEach(() => vi.restoreAllMocks());

    it('the run it names: starts that run\'s conversation, not the newest', () => {
        expect(ask({ runId: '1785542400' })).toMatchObject({ resumed: true });
        expect(launched()).toEqual(['claude', '--resume', OLD]);
    });

    it('the run it names: no run id still means the newest run', () => {
        expect(ask({})).toMatchObject({ resumed: true });
        expect(launched()).toEqual(['claude', '--resume', NEW]);
    });

    it('the run it names: a run id the name never had is refused, not swapped for the newest', () => {
        expect(ask({ runId: '1785549999' })).toMatchObject({ error: 'unknown_session' });
        expect(tmuxCalls.some((c) => c[0] === 'new-session')).toBe(false);
    });

    it('the run it names: a run id without an agent still names that run', () => {
        expect(ask({ agentKind: undefined, runId: '1785542400' })).toMatchObject({ resumed: true });
        expect(launched()).toEqual(['claude', '--resume', OLD]);
    });

    it('the run it names: a run id without an agent the name never had is refused', () => {
        expect(ask({ agentKind: undefined, runId: '1785549999' })).toMatchObject({ error: 'unknown_session' });
        expect(tmuxCalls.some((c) => c[0] === 'new-session')).toBe(false);
    });

    const startedAs = () => {
        const call = tmuxCalls.find((c) => c[0] === 'new-session') ?? [];
        return call[call.indexOf('-s') + 1];
    };

    it('next free name: a live name with a run id starts that conversation beside it', () => {
        liveSessions = ['hwip-runs'];
        expect(ask({ runId: '1785542400' })).toMatchObject({ resumed: true, sessionName: 'hwip-runs-2' });
        expect(startedAs()).toBe('hwip-runs-2');
        expect(launched()).toEqual(['claude', '--resume', OLD]);
    });

    it('next free name: skips every name of the family that is live', () => {
        liveSessions = ['hwip-runs', 'hwip-runs-2'];
        expect(ask({ runId: '1785542400' })).toMatchObject({ resumed: true, sessionName: 'hwip-runs-3' });
        expect(startedAs()).toBe('hwip-runs-3');
    });

    it('next free name: two resumes in a row do not take the same name', () => {
        rememberSessions([{ name: 'hwip-runs', cwd: PROJECT_DIR, agentKind: 'claude', runId: '1785544000', agentSessionId: THIRD }], Date.now() - 59_500);
        liveSessions = ['hwip-runs'];
        expect(ask({ runId: '1785542400' })).toMatchObject({ resumed: true, sessionName: 'hwip-runs-2' });
        expect(ask({ runId: '1785544000' })).toMatchObject({ resumed: true, sessionName: 'hwip-runs-3' });
    });

    it('next free name: counts from the family base, not from a suffixed name', () => {
        rememberSessions([{ name: 'hwip-runs-2', cwd: PROJECT_DIR, agentKind: 'claude', runId: '1785547000', agentSessionId: OLD }], Date.now() - 30_000);
        rememberSessions([{ name: 'hwip-runs-2', cwd: PROJECT_DIR, agentKind: 'claude', runId: '1785548000', agentSessionId: THIRD }]);
        liveSessions = ['hwip-runs', 'hwip-runs-2'];
        expect(ask({ sessionName: 'hwip-runs-2', runId: '1785547000' })).toMatchObject({ resumed: true, sessionName: 'hwip-runs-3' });
    });

    it('next free name: a conversation a live session is on already is not started twice', () => {
        // The run went up beside its name before, and the sweep recorded it there.
        rememberSessions([{ name: 'hwip-runs-2', cwd: PROJECT_DIR, agentKind: 'claude', runId: '1785547000', agentSessionId: OLD }]);
        liveSessions = ['hwip-runs', 'hwip-runs-2'];
        expect(ask({ runId: '1785542400' })).toMatchObject({ error: 'already_running', sessionName: 'hwip-runs' });
        expect(tmuxCalls.some((c) => c[0] === 'new-session')).toBe(false);
    });

    it('next free name: without a run id a live name is still refused', () => {
        liveSessions = ['hwip-runs'];
        expect(ask({})).toMatchObject({ error: 'already_running', sessionName: 'hwip-runs' });
        expect(tmuxCalls.some((c) => c[0] === 'new-session')).toBe(false);
    });

    it('the run it names: a run id that is not one is read as none', () => {
        expect(ask({ runId: '--resume=x' })).toMatchObject({ resumed: true });
        expect(launched()).toEqual(['claude', '--resume', NEW]);
    });
});

/**
 * Agents past claude and opencode, each measured against its real binary
 * (docs/session-runs.md Q42): the id the sweep recorded starts that
 * conversation. codex and pi exit at once on an id they cannot find, so the
 * flag goes on only when the conversation is still on disk; hermes starts a
 * new one instead, the way opencode does.
 */
describe('agent.session.resume.request — an agent that resumes by its id', () => {
    const device = computeListenerDeviceId();
    const UUID = '01a15d37-ca9e-7b12-8ed6-5b974d70f586';
    const CODEX_ID = `rollout-2026-10-21T15-48-19-${UUID}`;
    const PI_ID = `2026-10-21T06-48-52-641Z_${UUID}`;
    const piFile = join(TMP, '.pi', 'agent', 'sessions', `--${PROJECT_DIR.replace(/^\//, '').replace(/[/\\:]/g, '-')}--`, `${PI_ID}.jsonl`);
    let sent: Array<Record<string, unknown>>;
    const ask = (agentKind: string, agentSessionId: string) => {
        rememberSessions([{ name: 'hwip-ids', cwd: PROJECT_DIR, agentKind, agentSessionId }]);
        handleSessionResumeRequest(
            { subtype: 'agent.session.resume.request', targetDeviceId: device,
              sessionName: 'hwip-ids', agentKind, requestId: 'r1' },
            (data) => { sent.push(data); },
        );
        return sent.at(-1);
    };
    const launched = () => {
        const call = tmuxCalls.find((c) => c[0] === 'new-session') ?? [];
        return call.slice(call.indexOf('-c') + 2);
    };
    const write = (path: string) => {
        mkdirSync(join(path, '..'), { recursive: true });
        writeFileSync(path, '{}\n');
    };

    beforeEach(() => {
        vi.spyOn(console, 'log').mockImplementation(() => {});
        tmuxCalls = [];
        sent = [];
        liveSessions = [];
        newSessionFails = false;
        rmSync(join(TMP, 'state'), { recursive: true, force: true });
        rmSync(join(TMP, '.codex'), { recursive: true, force: true });
        rmSync(join(TMP, '.pi'), { recursive: true, force: true });
        // Both stores follow an env override; a machine that sets one would
        // otherwise answer these from its real store.
        vi.stubEnv('CODEX_HOME', '');
        vi.stubEnv('PI_CODING_AGENT_DIR', '');
    });
    afterEach(() => {
        vi.restoreAllMocks();
        vi.unstubAllEnvs();
    });

    it('resumes by its id: codex takes the rollout\'s thread id, not its file name', () => {
        write(join(TMP, '.codex', 'sessions', '2026', '10', '21', `${CODEX_ID}.jsonl`));
        expect(ask('codex', CODEX_ID)).toMatchObject({ resumed: true });
        expect(launched()).toEqual(['codex', '--no-alt-screen', 'resume', UUID]);
    });

    it('resumes by its id: codex starts fresh when the rollout is gone', () => {
        expect(ask('codex', CODEX_ID)).toMatchObject({ resumed: true });
        expect(launched()).toEqual(['codex', '--no-alt-screen']);
    });

    it('resumes by its id: pi opens the session file the run wrote', () => {
        write(piFile);
        expect(ask('pi', PI_ID)).toMatchObject({ resumed: true });
        expect(launched()).toEqual(['pi', '--tui-mode', 'regular', '--session', piFile]);
    });

    it('resumes by its id: pi starts fresh when the session file is gone', () => {
        expect(ask('pi', PI_ID)).toMatchObject({ resumed: true });
        expect(launched()).toEqual(['pi', '--tui-mode', 'regular']);
    });

    it('resumes by its id: hermes takes the session id', () => {
        expect(ask('hermes', '20261021_155015_2b41a7')).toMatchObject({ resumed: true });
        expect(launched()).toEqual(['hermes', '--resume', '20261021_155015_2b41a7']);
    });

    it('resumes by its id: codex carries the id exactly while its rollout is on disk', () => {
        const rollout = join(TMP, '.codex', 'sessions', '2026', '10', '21', `${CODEX_ID}.jsonl`);
        write(rollout);
        expect(ask('codex', CODEX_ID)).toMatchObject({ resumed: true });
        expect(launched()).toEqual(['codex', '--no-alt-screen', 'resume', UUID]);

        rmSync(rollout);
        tmuxCalls = [];
        liveSessions = [];
        expect(ask('codex', CODEX_ID)).toMatchObject({ resumed: true });
        expect(launched()).toEqual(['codex', '--no-alt-screen']);
    });

    it('resumes by its id: gemini, which takes no id, starts fresh', () => {
        expect(ask('gemini', UUID)).toMatchObject({ resumed: true });
        expect(launched()).toEqual(['gemini']);
    });
});

/**
 * A new session in a project, from the phone (`fresh: true`, hwip docs/session-runs.md Q47). The request still names a
 * session this machine recorded — that record is where the directory and the agent come from — but nothing of its
 * conversation is picked up, and a name that runs already is no reason to refuse: the session starts beside it.
 */
describe('agent.session.resume.request — fresh start', () => {
    const device = computeListenerDeviceId();
    const CONVERSATION = '1b5f3c8e-1d2a-4c6b-9e7f-123456789abc';
    let sent: Array<Record<string, unknown>>;
    const send = (data: Record<string, unknown>) => { sent.push(data); };
    const ask = (fields: Record<string, unknown> = {}) => {
        handleSessionResumeRequest(
            { subtype: 'agent.session.resume.request', targetDeviceId: device,
              sessionName: 'hwip-fresh', agentKind: 'claude', requestId: 'r1', fresh: true, ...fields },
            send,
        );
        return sent.at(-1);
    };
    const newSessions = () => tmuxCalls.filter((c) => c[0] === 'new-session');
    const launched = () => {
        const call = newSessions()[0] ?? [];
        return call.slice(call.indexOf('-c') + 2);
    };
    const startedAs = () => {
        const call = newSessions()[0] ?? [];
        return call[call.indexOf('-s') + 1];
    };

    // The family budget lives for the process: each case starts minutes after the last, so it begins full.
    let clock = Date.now();

    beforeEach(() => {
        clock += 10 * 60_000;
        vi.spyOn(Date, 'now').mockImplementation(() => clock);
        vi.spyOn(console, 'log').mockImplementation(() => {});
        tmuxCalls = [];
        sent = [];
        liveSessions = [];
        newSessionFails = false;
        rmSync(join(TMP, 'state'), { recursive: true, force: true });
        rmSync(join(TMP, '.claude'), { recursive: true, force: true });
        // The conversation is on disk, so a resume would pick it up: a fresh start must not.
        const dir = join(TMP, '.claude', 'projects', claudeProjectDirName(PROJECT_DIR));
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, `${CONVERSATION}.jsonl`), '{}\n');
        rememberSessions([{ name: 'hwip-fresh', cwd: PROJECT_DIR, agentKind: 'claude', runId: '1785542400', agentSessionId: CONVERSATION }]);
    });
    afterEach(() => vi.restoreAllMocks());

    it('fresh start: starts the recorded agent in the recorded directory with no conversation flag', () => {
        expect(ask()).toMatchObject({ resumed: true, sessionName: 'hwip-fresh' });
        expect(launched()).toEqual(['claude']);
        const call = newSessions()[0];
        expect(call[call.indexOf('-c') + 1]).toBe(PROJECT_DIR);
    });

    it('fresh start: a name that runs starts beside it under the next free name, with no run id', () => {
        liveSessions = ['hwip-fresh'];
        expect(ask()).toMatchObject({ resumed: true, sessionName: 'hwip-fresh-2' });
        expect(startedAs()).toBe('hwip-fresh-2');
        expect(launched()).toEqual(['claude']);
    });

    it('fresh start: a live session on the recorded conversation is no reason to refuse', () => {
        // The live session holds the very conversation the record names: a resume refuses here, a new session does not.
        rememberSessions([{ name: 'hwip-fresh', cwd: PROJECT_DIR, agentKind: 'claude', runId: '1785546000', agentSessionId: CONVERSATION }]);
        liveSessions = ['hwip-fresh'];
        expect(ask()).toMatchObject({ resumed: true, sessionName: 'hwip-fresh-2' });
    });

    it('fresh start: a family whose every name runs is refused, not grown without end', () => {
        liveSessions = ['hwip-fresh', ...Array.from({ length: 19 }, (_, i) => `hwip-fresh-${i + 2}`)];
        expect(ask()).toMatchObject({ error: 'already_running', sessionName: 'hwip-fresh' });
        expect(newSessions()).toEqual([]);
    });

    it('fresh start: an agent the name has no record of is refused, not swapped for the recorded one', () => {
        expect(ask({ agentKind: 'codex' })).toMatchObject({ error: 'unknown_session' });
        expect(newSessions()).toEqual([]);
    });

    it('fresh start: a request without fresh still resumes, and a live name without a run id is still refused', () => {
        expect(ask({ fresh: undefined })).toMatchObject({ resumed: true });
        expect(launched()).toEqual(['claude', '--resume', CONVERSATION]);
        tmuxCalls = [];
        expect(ask({ fresh: undefined })).toMatchObject({ error: 'already_running' });
    });

    it('fresh start: a family takes three new sessions a minute, whichever of its names the request carries', () => {
        expect(ask()).toMatchObject({ resumed: true, sessionName: 'hwip-fresh' });
        expect(ask()).toMatchObject({ resumed: true, sessionName: 'hwip-fresh-2' });
        rememberSessions([{ name: 'hwip-fresh-2', cwd: PROJECT_DIR, agentKind: 'claude', runId: '1785549000' }]);
        expect(ask({ sessionName: 'hwip-fresh-2' })).toMatchObject({ resumed: true, sessionName: 'hwip-fresh-3' });
        expect(ask()).toMatchObject({ error: 'rate_limited' });
        expect(newSessions()).toHaveLength(3);
        clock += 60_000;
        expect(ask()).toMatchObject({ resumed: true, sessionName: 'hwip-fresh-4' });
    });

    it('fresh start: a refused start does not spend the family budget', () => {
        // A name of the same family whose folder is gone: four refusals, each saying so.
        rememberSessions([{ name: 'hwip-fresh-9', cwd: join(TMP, 'work', 'deleted'), agentKind: 'claude', runId: '1785549000' }]);
        for (let i = 0; i < 4; i++) expect(ask({ sessionName: 'hwip-fresh-9' })).toMatchObject({ error: 'missing_directory' });
        expect(ask()).toMatchObject({ resumed: true, sessionName: 'hwip-fresh' });
    });

    it('fresh start: fresh that is not true is read as absent', () => {
        expect(ask({ fresh: 'yes' })).toMatchObject({ resumed: true });
        expect(launched()).toEqual(['claude', '--resume', CONVERSATION]);
    });
});

/**
 * A Terminal in a project, from the phone (`fresh: true` naming agent kind `shell`): `hwip sh --detach` in the directory
 * the named session ran in. The phone still names only a session; the directory comes from this machine's record.
 */
describe('agent.session.resume.request — Terminal start', () => {
    const device = computeListenerDeviceId();
    let sent: Array<Record<string, unknown>>;
    const ask = (fields: Record<string, unknown> = {}) => {
        handleSessionResumeRequest(
            { subtype: 'agent.session.resume.request', targetDeviceId: device,
              sessionName: 'hwip-term', agentKind: 'shell', requestId: 'r1', fresh: true, ...fields },
            (data) => { sent.push(data); },
        );
        return sent.at(-1);
    };
    const shellStarts = () => tmuxCalls.filter((c) => c[0] === 'new');
    let clock = Date.now();

    beforeEach(() => {
        sent = [];
        tmuxCalls = [];
        liveSessions = [];
        markedShells = new Set();
        rmSync(join(TMP, 'state'), { recursive: true, force: true });
        // A claude session ran here: its record gives the directory, whatever agent it ran.
        rememberSessions([{ name: 'hwip-term', cwd: PROJECT_DIR, agentKind: 'claude', runId: '1785546000' }]);
        clock += 10 * 60_000;
        vi.spyOn(Date, 'now').mockReturnValue(clock);
    });
    afterEach(() => vi.restoreAllMocks());

    it('opens the project\'s marked login shell in the recorded directory', () => {
        expect(ask()).toMatchObject({ resumed: true, sessionName: 'hwip-api-sh' });
        const call = shellStarts()[0];
        expect(call[call.indexOf('-c') + 1]).toBe(PROJECT_DIR);
        expect(call).toContain('@hwip_shell');
        expect(markedShells.has('hwip-api-sh')).toBe(true);
    });

    it('a Terminal already open answers as it is, with no second shell', () => {
        expect(ask()).toMatchObject({ resumed: true, sessionName: 'hwip-api-sh' });
        expect(ask()).toMatchObject({ resumed: true, sessionName: 'hwip-api-sh' });
        expect(shellStarts()).toHaveLength(1);
    });

    it('a session of that name hwip sh did not mark is refused, not taken over', () => {
        liveSessions = ['hwip-api-sh'];
        expect(ask()).toMatchObject({ error: 'already_running' });
        expect(shellStarts()).toEqual([]);
    });

    it('a name this machine never ran, or whose folder is gone, starts nothing', () => {
        expect(ask({ sessionName: 'hwip-nowhere' })).toMatchObject({ error: 'unknown_session' });
        rememberSessions([{ name: 'hwip-gone', cwd: join(TMP, 'work', 'deleted'), agentKind: 'claude', runId: '1785549000' }]);
        expect(ask({ sessionName: 'hwip-gone' })).toMatchObject({ error: 'missing_directory' });
        expect(shellStarts()).toEqual([]);
    });

    it('without fresh, shell is an agent kind like any other: no record, no start', () => {
        expect(ask({ fresh: undefined })).toMatchObject({ error: 'unknown_session' });
        expect(shellStarts()).toEqual([]);
    });
});


describe('agent.session.resume.request — sealed', () => {
    const phone = v2Party();
    let listenerKey = '';
    let sent: Array<Record<string, unknown>>;
    const send = (data: Record<string, unknown>) => { sent.push(data); };
    let next = 0;
    let rid = '';

    const body = (over: Record<string, unknown> = {}): string =>
        JSON.stringify({ v: 1, requestId: rid, at: new Date().toISOString(), agentKind: 'shell', fresh: true, ...over });
    const frame = (over: Record<string, unknown> = {}, sealed: string = body(), context = 'hwip-term', purpose = 'session.resume') => ({
        subtype: 'agent.session.resume.request',
        targetDeviceId: computeListenerDeviceId(),
        sessionName: 'hwip-term',
        requestId: rid,
        deviceId: 'dev_phone',
        subscriberPublicKey: phone.publicKey,
        encrypted: phone.seal(purpose, sealed, listenerKey, context),
        ...over,
    });
    const ask = async (msg: Record<string, unknown>) => {
        const before = sent.length;
        expect(handleSessionResumeRequest(msg as never, send)).toBe(true);
        await vi.waitFor(() => expect(sent.length).toBeGreaterThan(before), { timeout: 5000 });
        return sent.at(-1);
    };
    const shellStarts = () => tmuxCalls.filter((c) => c[0] === 'new');

    beforeAll(async () => {
        await initDeviceCrypto();
        listenerKey = getDevicePublicKey()!;
    });
    beforeEach(() => {
        vi.spyOn(console, 'log').mockImplementation(() => {});
        rid = `s${next++}`;
        sent = [];
        tmuxCalls = [];
        liveSessions = [];
        markedShells = new Set();
        rmSync(join(TMP, 'state'), { recursive: true, force: true });
        rememberSessions([{ name: 'hwip-term', cwd: PROJECT_DIR, agentKind: 'claude', runId: '1785546000' }]);
        setSubscriberTrust(trustEveryKey);
    });
    afterEach(() => {
        vi.restoreAllMocks();
        setSubscriberTrust(null);
    });

    it('starts the Terminal a sealed request from a trusted phone asks for', async () => {
        expect(await ask(frame())).toMatchObject({ subtype: 'agent.session.resume.result', requestId: rid, resumed: true });
        expect(shellStarts()).toHaveLength(1);
    });

    it('starts nothing for a plaintext request once this listener has sealed — a shell included', async () => {
        setSubscriberTrust({ ...trustEveryKey, sealedOnly: () => true });
        const plain = { subtype: 'agent.session.resume.request', targetDeviceId: computeListenerDeviceId(), sessionName: 'hwip-term',
            requestId: rid, agentKind: 'shell', fresh: true };
        expect(await ask(plain)).toMatchObject({ error: 'e2ee_required' });
        expect(tmuxCalls.filter((c) => c[0] === 'new' || c[0] === 'new-session')).toEqual([]);
        expect(checkRateLimit('hwip-term', undefined, SUBMIT_COST)).toBe(true);
    });

    it('takes agentKind and fresh from the sealed body, not from fields outside the seal', async () => {
        // A relay turning a sealed "start the agent" into a shell: the clear fields say shell, the body does not.
        const turned = frame({ agentKind: 'shell', fresh: true }, body({ agentKind: 'claude', fresh: false }));
        const reply = await ask(turned);
        expect(shellStarts()).toEqual([]);
        expect(reply).not.toHaveProperty('error', 'e2ee_required');
        // And the other way: a sealed shell start is not undone by clear fields naming the agent.
        rid = `s${next++}`;
        expect(await ask(frame({ agentKind: 'claude', fresh: false }))).toMatchObject({ resumed: true });
        expect(shellStarts()).toHaveLength(1);
    });

    it('refuses a forged seal and a replay, starting nothing the second time', async () => {
        const relay = v2Party();
        const forged = [
            frame({ encrypted: relay.seal('session.resume', body(), listenerKey, 'hwip-term') }),
            frame({}, body(), 'hwip-api'),
            frame({}, body(), 'hwip-term', 'session.exit'),
            frame({ requestId: 'other' }),
            frame({}, body({ at: '2020-01-01T00:00:00.000Z' })),
            frame({}, body({ fresh: 'yes' })),
        ];
        for (const msg of forged) expect(await ask(msg)).toMatchObject({ error: 'bad_request' });
        expect(shellStarts()).toEqual([]);
        rid = `s${next++}`;
        const once = frame();
        expect(await ask(once)).toMatchObject({ resumed: true });
        expect(await ask(once)).toMatchObject({ error: 'bad_request' });
        expect(shellStarts()).toHaveLength(1);
    });

    it('refuses a sealed run id that is not one rather than falling back to the newest run', async () => {
        expect(await ask(frame({}, body({ agentKind: 'claude', fresh: false, runId: '../x' })))).toMatchObject({ error: 'bad_request' });
        expect(tmuxCalls.filter((c) => c[0] === 'new-session')).toEqual([]);
    });

    it('refuses a sealed envelope with no key to answer it', async () => {
        expect(await ask(frame({ subscriberPublicKey: undefined }))).toMatchObject({ error: 'e2ee_required' });
        expect(shellStarts()).toEqual([]);
    });
});
