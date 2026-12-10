import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Install } from './installs.js';
import { runUpdate, type UpdateDeps } from './update.js';

const npm: Install = { bin: '/p/bin/hwip', real: '/p/lib/node_modules/@hwip/cli/dist/cli.js', kind: 'npm', prefix: '/p', version: '1.0.0', current: true };
const brew: Install = { bin: '/b/Cellar/hwip/1.0.0/libexec/cli.js', real: '/b/Cellar/hwip/1.0.0/libexec/cli.js', kind: 'brew', version: '1.0.0', current: true };

let ran: string[][];
let out: string[];
const deps = (over: Partial<UpdateDeps> = {}): UpdateDeps => ({
    version: '1.0.0',
    installs: () => [npm],
    latestVersion: async () => '1.1.0',
    exists: () => true,
    run: (command, args) => { ran.push([command, ...args]); return 0; },
    listening: () => true,
    sudo: () => false,
    service: () => null,
    ...over,
});
beforeEach(() => {
    ran = [];
    out = [];
    for (const method of ['log', 'error'] as const) vi.spyOn(console, method).mockImplementation((line: string) => { out.push(line); });
});
afterEach(() => vi.restoreAllMocks());

const install = ['/p/bin/npm', 'install', '-g', '--prefix', '/p', '@hwip/cli@latest'];
const restart = [process.execPath, npm.real, 'listener', '--restart'];

describe('hwip update', () => {
    it("updates an npm install with that prefix's npm and restarts on the new build", async () => {
        expect(await runUpdate({}, deps())).toBe(0);
        expect(ran).toEqual([install, restart]);
    });

    it('falls back to npm on PATH for a prefix with none of its own', async () => {
        await runUpdate({}, deps({ exists: () => false }));
        expect(ran[0][0]).toBe('npm');
    });

    it('upgrades a Homebrew formula and restarts through its link', async () => {
        await runUpdate({}, deps({ installs: () => [brew] }));
        expect(ran).toEqual([['brew', 'upgrade', 'hwip'], ['/b/bin/hwip', 'listener', '--restart']]);
    });

    it('registers a service again when it starts another build', async () => {
        await runUpdate({}, deps({ service: () => ({ cliPath: npm.real, loaded: true }) }));
        expect(ran[1]).toEqual(restart);
        ran = [];
        await runUpdate({}, deps({ service: () => ({ cliPath: '/other/cli.js', loaded: true }), listening: () => false }));
        expect(ran[1]).toEqual([process.execPath, npm.real, 'listener', '--install-service']);
        ran = [];
        await runUpdate({}, deps({ installs: () => [brew], service: () => ({ cliPath: brew.real, loaded: true }) }));
        expect(ran[1]).toEqual(['/b/bin/hwip', 'listener', '--install-service']);
    });

    it('loads and starts a service the manager does not hold instead of restarting it', async () => {
        const unloaded = () => ({ cliPath: npm.real, loaded: false });
        const register = [process.execPath, npm.real, 'listener', '--install-service'];
        await runUpdate({}, deps({ service: unloaded, listening: () => false }));
        expect(ran).toEqual([install, register]);
        await runUpdate({}, deps({ sudo: () => true, service: unloaded, listening: () => false }));
        expect(out.join('\n')).toContain(`without sudo: ${register.join(' ')}`);
    });

    it('starts no listener on a computer that had none', async () => {
        await runUpdate({}, deps({ listening: () => false }));
        expect(ran).toEqual([install]);
    });

    it('never restarts the listener as root under sudo', async () => {
        expect(await runUpdate({}, deps({ sudo: () => true }))).toBe(0);
        expect(ran).toEqual([install]);
        expect(out.join('\n')).toContain(`without sudo: ${restart.join(' ')}`);
        await runUpdate({}, deps({ sudo: () => true, service: () => ({ cliPath: '/other/cli.js', loaded: true }), listening: () => false }));
        expect(out.join('\n')).toContain(`${npm.real} listener --install-service`);
        expect(ran).toEqual([install, install]);
    });

    it('restarts nothing after a failed install', async () => {
        const code = await runUpdate({}, deps({ run: (c, a) => { ran.push([c, ...a]); return 243; } }));
        expect(code).toBe(1);
        expect(ran).toEqual([install]);
    });

    it('says so when the restart fails', async () => {
        expect(await runUpdate({}, deps({ run: (c) => (c === '/p/bin/npm' ? 0 : 1) }))).toBe(1);
        expect(out.join('\n')).toContain(`run: ${restart.join(' ')}`);
    });

    it('registers a service again when its restart fails', async () => {
        const code = await runUpdate({}, deps({
            service: () => ({ cliPath: npm.real, loaded: true }),
            run: (c, a) => { ran.push([c, ...a]); return a.includes('--restart') ? 1 : 0; },
        }));
        expect(code).toBe(0);
        expect(ran.at(-1)).toEqual([process.execPath, npm.real, 'listener', '--install-service']);
    });

    it('says to register the service when neither restart nor registering worked', async () => {
        const code = await runUpdate({}, deps({
            service: () => ({ cliPath: npm.real, loaded: true }),
            run: (c) => (c === '/p/bin/npm' ? 0 : 1),
        }));
        expect(code).toBe(1);
        expect(out.join('\n')).toContain(`run: ${process.execPath} ${npm.real} listener --install-service`);
    });

    it('lists the other installs without touching them', async () => {
        await runUpdate({}, deps({ installs: () => [npm, { ...npm, bin: '/q/bin/hwip', prefix: '/q', current: false }] }));
        expect(ran).toEqual([install, restart]);
        expect(out.join('\n')).toContain('npm install -g --prefix /q @hwip/cli@latest');
    });

    it('does nothing when already newest, and --dry-run only prints', async () => {
        expect(await runUpdate({}, deps({ latestVersion: async () => '1.0.0' }))).toBe(0);
        expect(await runUpdate({ 'dry-run': true }, deps())).toBe(0);
        expect(ran).toEqual([]);
        expect(out.join('\n')).toContain(install.join(' '));
    });

    it('prints the manual command for a checkout, an npx run or no install at all', async () => {
        for (const kind of ['other', 'npx'] as const) {
            expect(await runUpdate({}, deps({ installs: () => [{ ...npm, kind, prefix: undefined }] }))).toBe(1);
        }
        expect(await runUpdate({}, deps({ installs: () => [] }))).toBe(1);
        expect(ran).toEqual([]);
        expect(out.join('\n')).toContain('npm i -g @hwip/cli');
    });
});
