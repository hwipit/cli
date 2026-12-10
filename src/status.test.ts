import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { HwipError } from './errors.js';
import { collectStatus, runStatus, type HealthCheck, type StatusDeps } from './status.js';

const VERSION = '1.2.0';
const KEY_A = 'MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEaxfR8uEsQkf4vOblY6RA8ncDfYEt6zOg9KE5RdiYwpZP40Li/hp/m47n60p8D54WK84zV2sxXs7LtkBoN79R9Q==';

const deps = (over: Partial<StatusDeps> = {}): StatusDeps => ({
    version: VERSION,
    configProblem: () => null,
    apiKey: () => 'hwip_secretkey123',
    apiProblem: () => null,
    listDevices: async () => [{ deviceId: 'dev_listener_me', publicKey: KEY_A, isOnline: true, lastSeenAt: '2026-12-10T00:00:00Z' }],
    deviceId: () => 'dev_listener_me',
    localPublicKey: () => KEY_A,
    listener: () => ({ pid: 42, version: VERSION }),
    serviceRows: () => [],
    serviceElsewhere: () => false,
    installs: () => [{ bin: '/p/bin/hwip', real: '/p/lib/cli.js', kind: 'npm', prefix: '/p', version: VERSION, current: true }],
    latestVersion: async () => VERSION,
    plugin: () => ({ installed: true, pin: VERSION }),
    ...over,
});

const codes = async (over: Partial<StatusDeps> = {}) =>
    (await collectStatus(deps(over))).filter((c) => c.state !== 'pass').map((c: HealthCheck) => c.code);

describe('the Claude Code plugin', () => {
    it('reads the pin from the installed plugin, and judges none without a plugin file', async () => {
        const { claudePlugin } = await import('./status.js');
        const home = mkdtempSync(join(tmpdir(), 'hwip-plugin-'));
        try {
            const root = join(home, 'cache');
            mkdirSync(join(home, '.claude', 'plugins'), { recursive: true });
            mkdirSync(join(root, 'scripts'), { recursive: true });
            const installed = (plugins: object) =>
                writeFileSync(join(home, '.claude', 'plugins', 'installed_plugins.json'), JSON.stringify({ plugins }));
            writeFileSync(join(root, 'scripts', 'hwip-mcp.sh'), '#!/bin/sh\nHWIP_CLI_VERSION=0.1.32\n');
            expect(claudePlugin(home, false)).toBeNull();
            expect(claudePlugin(home, true)).toEqual({ installed: false });
            installed({ 'hwip@hwip': [{ installPath: root }] });
            expect(claudePlugin(home, true)).toEqual({ installed: true, pin: '0.1.32' });
            installed({});
            writeFileSync(join(home, '.claude.json'), JSON.stringify({ mcpServers: { hwip: {} } }));
            // A launcher under the current directory is not this computer's plugin.
            const cwd = process.cwd();
            process.chdir(root);
            try {
                expect(claudePlugin(home, true)).toEqual({ installed: true });
            } finally {
                process.chdir(cwd);
            }
        } finally {
            rmSync(home, { recursive: true, force: true });
        }
    });
});

describe('hwip status checks', () => {
    afterEach(() => vi.restoreAllMocks());

    it('is all pass on a healthy computer', async () => {
        expect(await codes()).toEqual([]);
    });

    it('reports a missing key and does not call the server', async () => {
        const listDevices = vi.fn();
        expect(await codes({ apiKey: () => undefined, listDevices })).toEqual(['not-logged-in']);
        expect(listDevices).not.toHaveBeenCalled();
    });

    it('tells a rejected key from an unreachable server', async () => {
        const reject = (status: number) => async () => { throw new HwipError('no', 'X', status); };
        expect(await codes({ listDevices: reject(401) })).toEqual(['api-key-rejected']);
        expect(await codes({ listDevices: reject(403) })).toEqual(['api-key-rejected']);
        expect(await codes({ listDevices: reject(500) })).toEqual(['server-unreachable']);
    });

    it('reports a listener that is down, stale, or offline for the server', async () => {
        expect(await codes({ listener: () => null })).toEqual(['listener-down']);
        expect(await codes({ listener: () => ({ pid: 1, version: '1.0.0' }) })).toEqual(['listener-stale']);
        expect(await codes({
            listDevices: async () => [{ deviceId: 'dev_listener_me', publicKey: KEY_A, isOnline: false }],
        })).toEqual(['listener-offline']);
    });

    it('reports a key the server does not hold for this computer', async () => {
        expect(await codes({ localPublicKey: () => 'b3RoZXI=' })).toEqual(['key-mismatch']);
        expect(await codes({ localPublicKey: () => null })).toEqual(['key-mismatch']);
        expect(await codes({ listDevices: async () => [] })).toEqual(['device-unregistered']);
    });

    it('tells a damaged key file from a missing one', async () => {
        expect(await codes({ localPublicKey: () => { throw new Error('device-keys.json cannot be read'); } }))
            .toEqual(['key-unreadable']);
    });

    it('reports a second install, a newer release and a plugin that is missing or behind', async () => {
        const one = deps().installs()[0];
        expect(await codes({ installs: () => [one, { ...one, bin: '/b/bin/hwip', prefix: '/b', current: false }] }))
            .toEqual(['multiple-installs']);
        expect(await codes({ latestVersion: async () => '1.3.0' })).toEqual(['update-available']);
        expect(await codes({ latestVersion: async () => null })).toEqual(['registry-unreachable']);
        expect(await codes({ plugin: () => ({ installed: false }) })).toEqual(['plugin-missing']);
        expect(await codes({ plugin: () => ({ installed: true, pin: '1.1.0' }) })).toEqual(['plugin-pin-stale']);
        expect(await codes({ plugin: () => ({ installed: true }) })).toEqual([]);
        expect(await codes({ plugin: () => null })).toEqual([]);
    });

    it('carries a code and a fix on every check that did not pass', async () => {
        const checks = await collectStatus(deps({
            listener: () => null,
            configProblem: () => 'config.json is not JSON',
            serviceRows: () => [{ label: 'service points at /gone', state: 'fail' }],
            localPublicKey: () => 'b3RoZXI=',
        }));
        const bad = checks.filter((c) => c.state !== 'pass');
        expect(bad.map((c) => c.code)).toEqual(['config-ignored', 'listener-down', 'service-unhealthy', 'key-mismatch']);
        expect(bad.every((c) => c.fix)).toBe(true);
    });

    it('prints one JSON object, hides the key, and exits 1 only on a failure', async () => {
        const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
        const failing = deps({ listDevices: async () => { throw new Error('bad hwip_secretkey123'); } });
        expect(await runStatus({ json: true }, failing)).toBe(1);
        expect(log).toHaveBeenCalledTimes(1);
        const printed = log.mock.calls[0][0] as string;
        expect(printed).not.toContain('hwip_secretkey123');
        expect(JSON.parse(printed)).toMatchObject({ version: VERSION, healthy: false });
        expect(await runStatus({ json: true }, deps({ listener: () => ({ pid: 1, version: '1.0.0' }) }))).toBe(0);
    });

    it('says a refused base URL is a setting, not the network, and sends nothing', async () => {
        const listDevices = vi.fn();
        expect(await codes({ apiProblem: () => 'HWIP_BASE_URL points elsewhere', listDevices })).toEqual(['api-url-invalid']);
        expect(listDevices).not.toHaveBeenCalled();
    });

    it('suggests registering the service when a restart cannot do it', async () => {
        const fix = async (over: Partial<StatusDeps>, id: string) =>
            (await collectStatus(deps(over))).find((c) => c.id === id)?.fix;
        const stale = () => ({ pid: 1, version: '1.0.0' });
        const rows = () => [{ label: 'registered but launchd is not running it', state: 'warn' as const, unloaded: true as const }];
        expect(await fix({ serviceRows: rows }, 'service')).toBe('hwip listener --install-service');
        // A listener started by hand beside an unloaded service.
        expect(await fix({ serviceRows: rows, listener: stale }, 'listener')).toBe('hwip listener --install-service');
        expect(await fix({ serviceRows: rows, listener: () => null }, 'listener')).toBe('hwip listener --install-service');
        // A failing unit is held: restarting it is enough.
        const failing = () => [{ label: 'the unit keeps failing', state: 'warn' as const, failing: true as const }];
        expect(await fix({ serviceRows: failing }, 'service')).toBe('hwip listener --restart');
        expect(await fix({ serviceRows: failing, listener: () => null }, 'listener')).toBe('hwip listener --restart');
        // Unless it was registered from another install, or something about the registration is broken too.
        expect(await fix({ serviceRows: failing, serviceElsewhere: () => true }, 'service')).toBe('hwip listener --install-service');
        const broken = () => [...failing(), { label: 'service points at /gone', state: 'fail' as const }];
        expect(await fix({ serviceRows: broken }, 'service')).toBe('hwip listener --install-service');
        expect(await fix({ listener: () => null }, 'listener')).toBe('hwip listener --restart');
        expect(await fix({ listener: stale }, 'listener')).toBe('hwip listener --restart');
        expect(await fix({ listener: stale, serviceElsewhere: () => true }, 'listener')).toBe('hwip listener --install-service');
    });

    // The real wiring, under an empty HOME: only GETs go out, nothing lands on disk.
    const live = async (fetchFn: typeof fetch, run: (home: string, mod: typeof import('./status.js')) => Promise<void>) => {
        const home = mkdtempSync(join(tmpdir(), 'hwip-status-live-'));
        vi.stubEnv('HOME', home);
        vi.stubEnv('HWIP_API_KEY', 'hwip_secretkey123');
        vi.stubGlobal('fetch', fetchFn);
        try {
            vi.resetModules();
            await run(home, await import('./status.js'));
        } finally {
            vi.useRealTimers();
            vi.unstubAllEnvs();
            vi.unstubAllGlobals();
            rmSync(home, { recursive: true, force: true });
        }
    };

    it('only reads: GET requests and no file', async () => {
        const methods: string[] = [];
        const answer = (async (_url: unknown, init?: RequestInit) => {
            methods.push(init?.method ?? 'GET');
            return new Response(JSON.stringify({ data: [] }), { headers: { 'content-type': 'application/json' } });
        }) as typeof fetch;
        await live(answer, async (home, mod) => {
            await mod.collectStatus(mod.statusDeps());
            expect(methods).toEqual(['GET', 'GET']); // the registry and /devices
            expect(existsSync(join(home, '.hwip'))).toBe(false);
        });
    });

    it('gives up on a server that never answers', async () => {
        const hang = ((_url: unknown, init?: RequestInit) => new Promise((_, reject) => {
            init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
        })) as typeof fetch;
        await live(hang, async (_home, mod) => {
            vi.useFakeTimers();
            const checks = mod.collectStatus({ ...mod.statusDeps(), listener: () => null, serviceRows: () => [], latestVersion: async () => null });
            await vi.advanceTimersByTimeAsync(8_000);
            expect((await checks).find((c) => c.id === 'server')?.code).toBe('server-unreachable');
        });
    });

    it('hides a proxy password quoted in an error', async () => {
        const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
        await runStatus({ json: true }, deps({
            listDevices: async () => { throw new Error('connect to http://me:hunter2@proxy.local failed'); },
        }));
        expect(log.mock.calls[0][0]).not.toContain('hunter2');
    });

    it('creates no key file when it looks for the stored key', async () => {
        const home = mkdtempSync(join(tmpdir(), 'hwip-status-'));
        const before = process.env.HOME;
        process.env.HOME = home;
        try {
            vi.resetModules();
            const { readStoredDevicePublicKey } = await import('./crypto.js');
            expect(readStoredDevicePublicKey()).toBeNull();
            expect(existsSync(join(home, '.hwip'))).toBe(false);
            mkdirSync(join(home, '.hwip'));
            writeFileSync(join(home, '.hwip', 'device-keys.json'), '{"publicKey":"x"}');
            expect(() => readStoredDevicePublicKey()).toThrow('no key pair');
        } finally {
            process.env.HOME = before;
            rmSync(home, { recursive: true, force: true });
        }
    });
});
