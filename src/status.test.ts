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
    ...over,
});

const codes = async (over: Partial<StatusDeps> = {}) =>
    (await collectStatus(deps(over))).filter((c) => c.state !== 'pass').map((c: HealthCheck) => c.code);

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

    it('fixes a service that is only down with a restart', async () => {
        const fix = async (label: string, state: 'warn' | 'fail') =>
            (await collectStatus(deps({ serviceRows: () => [{ label, state }] }))).find((c) => c.id === 'service')?.fix;
        expect(await fix('registered but launchd is not running it', 'warn')).toBe('hwip listener --restart');
        expect(await fix('service points at /gone', 'fail')).toBe('hwip listener --install-service');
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
            expect(methods).toEqual(['GET']);
            expect(existsSync(join(home, '.hwip'))).toBe(false);
        });
    });

    it('gives up on a server that never answers', async () => {
        const hang = ((_url: unknown, init?: RequestInit) => new Promise((_, reject) => {
            init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
        })) as typeof fetch;
        await live(hang, async (_home, mod) => {
            vi.useFakeTimers();
            const checks = mod.collectStatus({ ...mod.statusDeps(), listener: () => null, serviceRows: () => [] });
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
