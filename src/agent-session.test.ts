import { expect, it, vi } from 'vitest';
import { bindCodexStop, sessionName } from './agent-session.js';
import { codexPaneForId } from '@hwip/mcp-server/dist/session-route.js';

vi.mock('@hwip/mcp-server/dist/session-route.js', () => ({ codexPaneForId: vi.fn() }));

it('binds Stop and presence to the root thread even when the daemon inherited a live unrelated pane', () => {
    expect(bindCodexStop(null, {})).toBe(false);
    expect(bindCodexStop('{', {})).toBe(false);
    const env: NodeJS.ProcessEnv = { TMUX: 'socket', TMUX_PANE: '%41' };
    const session_id = '018bcfe5-6800-7000-8000-000000000001';
    const input = JSON.stringify({ hook_event_name: 'Stop', session_id, cwd: '/repo' });
    expect(bindCodexStop(input, env)).toBe(false);
    vi.mocked(codexPaneForId).mockReturnValueOnce({ name: 'correct', pane: '%235' });
    expect(bindCodexStop(input, env)).toBe(true);
    expect(codexPaneForId).toHaveBeenCalledWith(session_id, '/repo');
    expect(env.TMUX_PANE).toBe('%235');
    expect(sessionName(env)).toBe('correct');
});

it('never asks tmux for its current client when the pane is absent', () => {
    expect(sessionName({ TMUX: 'socket' })).toBeUndefined();
});
