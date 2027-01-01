import { codexPaneForId } from '@hwip/mcp-server/dist/session-route.js';
import { execFileSync } from 'node:child_process';
import { listenerDeviceId } from './listener-device-id.js';

/**
 * Stable agent-session grouping when running inside a tmux agent session, so a
 * push or hook event files under the same session key as the listener's own
 * pushes — surviving Claude session-UUID rotation, and letting the phone open
 * the agent chat (with its live terminal and key row) instead of a bare push
 * screen: `buildNotificationDeepLink` needs BOTH fields
 * (apps/mobile/src/navigation/linking.ts).
 *
 * The device id MUST equal the listener's `computeListenerDeviceId`, so it's
 * resolved the same way (machine-id hash → sticky file → hostname) via the
 * shared read-only helper — NOT a bare hostname hash, which drifts from the
 * listener's id when a machine id is readable and files the push under a
 * non-matching session key.
 *
 * One definition for every sender in this package: `hwip notify` (hwip-hook.ts)
 * and `hwip ask` (ask.ts). The MCP server has its own copy of the same rule
 * (mcp-server/src/config.ts) because it is a separate package.
 */
function currentPane(env: NodeJS.ProcessEnv, requireAncestor: boolean) {
    const pane = env.TMUX_PANE;
    if (!env.TMUX || !pane || !/^%\d+$/.test(pane)) return;
    try {
        const opts = { encoding: 'utf8', timeout: 1500, stdio: 'pipe' } as const;
        const row = execFileSync('tmux', ['display-message', '-p', '-t', pane, '#{pane_id} #{pane_pid} #S'], opts);
        const match = row.trim().match(/^(%\d+) (\d+) (.+)$/);
        if (!match || match[1] !== pane) return;
        if (requireAncestor) {
            // A daemon can inherit a valid pane belonging to an unrelated client.
            const table = execFileSync('ps', ['-axo', 'pid=,ppid='], opts);
            const parents = new Map(table.trim().split('\n').map(line => {
                const [child, parent] = line.trim().split(/\s+/);
                return [child, parent] as const;
            }));
            let pid: string | undefined = String(process.pid);
            for (let hop = 0; pid && pid !== match[2] && hop < 12; hop++) pid = parents.get(pid);
            if (pid !== match[2]) return;
        }
        return { pane, name: match[3] };
    } catch {
        return undefined;
    }
}

export function sessionName(env: NodeJS.ProcessEnv = process.env, thread = env.CODEX_THREAD_ID, cwd = process.cwd()): string | undefined {
    if (env.TMUX && env.HWIP_AGENT_SESSION_NAME?.trim()) return env.HWIP_AGENT_SESSION_NAME.trim();
    return currentPane(env, !!thread)?.name ?? (thread ? codexPaneForId(thread, cwd)?.name : undefined);
}

export const agentSessionContext = (): { agentDeviceId: string; agentSessionName: string } | null => {
    const name = sessionName();
    return name ? { agentDeviceId: listenerDeviceId(), agentSessionName: name } : null;
};

/** A shared Codex daemon inherits another pane's environment. Read the
 * root session from Stop JSON before checking presence or sending. */
export function bindCodexStop(input: string | null, env: NodeJS.ProcessEnv): boolean {
    let event;
    if (input === null) return false;
    if (!input) return true;
    try { event = JSON.parse(input); } catch { return false; }
    if (event?.hook_event_name !== 'Stop' || typeof event.session_id !== 'string') return true;
    const rollout = typeof event.transcript_path === 'string' && event.transcript_path.includes('/rollout-');
    if (!rollout && !/^[0-9a-f]{8}-[0-9a-f]{4}-7/i.test(event.session_id) && !env.CODEX_THREAD_ID) return true;
    const target = currentPane(env, true) ?? codexPaneForId(event.session_id, typeof event.cwd === 'string' ? event.cwd : process.cwd());
    if (!target) return false;
    env.HWIP_AGENT_SESSION_NAME = target.name;
    env.CODEX_THREAD_ID = event.session_id;
    env.TMUX_PANE = target.pane;
    return true;
}
