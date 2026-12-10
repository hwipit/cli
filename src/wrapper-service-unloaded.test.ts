import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// `hwip cc` replacing the listener of an installed service whose restart the service manager refuses.

const svc = vi.hoisted(() => ({ loaded: true }));

vi.mock('./listener-service.js', async (importOriginal) => ({
    ...(await importOriginal<typeof import('./listener-service.js')>()),
    serviceInstalled: () => true,
    serviceLoaded: () => svc.loaded,
    restartService: () => ({ ok: false, reason: 'launchctl kickstart failed', notes: [] }),
}));
vi.mock('./listener-process.js', async (importOriginal) => ({
    ...(await importOriginal<typeof import('./listener-process.js')>()),
    runningListenerPid: () => null,
    listenerLogSize: () => 0,
}));

const { ensureListenerRunning } = await import('./wrapper.js');

let err: string[];
beforeEach(() => {
    err = [];
    vi.spyOn(console, 'error').mockImplementation((line: string) => { err.push(line); });
});
afterEach(() => vi.restoreAllMocks());

describe('ensureListenerRunning when the service restart fails', () => {
    it('says to load and start a service that is not loaded', async () => {
        svc.loaded = false;
        await ensureListenerRunning(false);
        expect(err.join('\n')).toContain('hwip listener --install-service');
    });

    it('adds no load advice for a loaded one', async () => {
        svc.loaded = true;
        await ensureListenerRunning(false);
        expect(err.join('\n')).toContain('launchctl kickstart failed');
        expect(err.join('\n')).not.toContain('--install-service');
    });
});
