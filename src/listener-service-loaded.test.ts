import { afterEach, describe, expect, it, vi } from 'vitest';

// The one judgement of "does the service manager hold the service", against a fake launchctl and systemctl.

const calls: string[][] = [];
let held = true;
let activeState = 'inactive';
vi.mock('child_process', () => ({
    execFileSync: (program: string, args: string[]) => {
        calls.push([program, ...args]);
        if (args.includes('show')) return `${activeState}\n`;
        if (!held) throw Object.assign(new Error('exit 113'), { stderr: Buffer.from('Could not find service') });
        return '';
    },
}));

const { serviceHealthChecks, serviceLoaded } = await import('./listener-service.js');

afterEach(() => {
    calls.length = 0;
    held = true;
    activeState = 'inactive';
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
});

describe('serviceLoaded', () => {
    it('asks launchd about this user\'s job, loaded or not', () => {
        vi.spyOn(process, 'getuid').mockReturnValue(501);
        expect(serviceLoaded('darwin')).toBe(true);
        held = false;
        expect(serviceLoaded('darwin')).toBe(false);
        expect(calls[0]).toEqual(['launchctl', 'print', 'gui/501/app.hwip.listener']);
    });

    it('asks about the invoking user\'s job under sudo, not root\'s', () => {
        vi.spyOn(process, 'getuid').mockReturnValue(0);
        vi.stubEnv('SUDO_UID', '501');
        serviceLoaded('darwin');
        expect(calls[0]).toEqual(['launchctl', 'print', 'gui/501/app.hwip.listener']);
    });

    it('asks systemd whether the unit is running', () => {
        expect(serviceLoaded('linux')).toBe(true);
        held = false;
        expect(serviceLoaded('linux')).toBe(false);
        expect(calls[0]).toEqual(['systemctl', '--user', 'is-active', '--quiet', 'app.hwip.listener.service']);
    });
});

describe('a systemd unit that keeps failing', () => {
    const rows = () => serviceHealthChecks({
        manager: 'systemd', supported: true, installed: true, label: 'app.hwip.listener.service',
        plistPath: '/tmp/app.hwip.listener.service', nodePath: null, cliPath: null, pathEnv: null, langEnv: null, missing: [],
    });

    it.each(['failed', 'activating'])('is held, not unloaded, when %s', (state) => {
        held = false;
        activeState = state;
        expect(serviceLoaded('linux')).toBe(true);
        expect(rows().at(-1)).toMatchObject({ label: expect.stringContaining('hwip listener --restart'), state: 'warn' });
        expect(rows().some((row) => row.unloaded)).toBe(false);
    });

    it('is not held when only stopped', () => {
        held = false;
        expect(serviceLoaded('linux')).toBe(false);
        expect(rows().at(-1)).toMatchObject({ unloaded: true });
    });
});
