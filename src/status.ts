// `hwip status`: is this computer reachable from the phone, and if not, what
// to run. Read-only — no key pair, file or server row is created or changed.

import { flagOn } from './args.js';
import { configIgnoredBecause, keyIsFromFile, loadConfig, resolveBaseUrl, resolvedEnv, VERSION } from './config.js';
import { readStoredDevicePublicKey } from './crypto.js';
import { HwipHook } from './hwip-hook.js';
import { listenerDeviceId } from './listener-device-id.js';
import { isListenerPid, runningListenerPid, runningListenerVersion } from './listener-process.js';
import { serviceHealthChecks, serviceStatus, type ServiceHealthRow } from './listener-service.js';
import { redactSecrets } from './redact.js';

export interface HealthCheck {
    id: string;
    state: 'pass' | 'warn' | 'fail';
    /** Machine-readable reason; set on every check that did not pass. */
    code?: string;
    detail: string;
    /** What to run (or do) about it; set with `code`. */
    fix?: string;
}

/** This computer's row in `GET /devices`. */
export interface StatusDevice {
    deviceId: string;
    publicKey?: string;
    isOnline?: boolean;
    lastSeenAt?: string;
}

export interface StatusDeps {
    version: string;
    /** Why config.json is ignored, or null. */
    configProblem: () => string | null;
    apiKey: () => string | undefined;
    /** Why no request can go out (a base URL the key must not be sent to, or none at all), or null. */
    apiProblem: () => string | null;
    listDevices: () => Promise<StatusDevice[]>;
    deviceId: () => string;
    localPublicKey: () => string | null;
    listener: () => { pid: number; version: string | null } | null;
    serviceRows: () => ServiceHealthRow[];
}

const SERVER_TIMEOUT_MS = 8_000;
const RESTART = 'hwip listener --restart';

export const statusDeps = (args: Record<string, string | boolean> = {}): StatusDeps => {
    const flag = (name: string): string | undefined => (typeof args[name] === 'string' ? args[name] : undefined);
    const config = loadConfig();
    const apiKey = () => flag('key') || resolvedEnv('HWIP_API_KEY') || config.apiKey;
    const baseUrl = () => resolveBaseUrl(flag('base-url'), config, keyIsFromFile(flag('key'), config));
    return {
        version: VERSION,
        apiProblem: () => {
            try {
                baseUrl();
                return null;
            } catch (err) {
                return err instanceof Error ? err.message : String(err);
            }
        },
        configProblem: configIgnoredBecause,
        apiKey,
        listDevices: () => new HwipHook({
            apiKey: apiKey() ?? '',
            baseUrl: baseUrl(),
            timeout: SERVER_TIMEOUT_MS,
        }).listDevices(),
        deviceId: listenerDeviceId,
        localPublicKey: readStoredDevicePublicKey,
        listener: () => {
            const pid = runningListenerPid();
            // A reused pid is alive too: only a listener's command line counts.
            return pid !== null && isListenerPid(pid) ? { pid, version: runningListenerVersion() } : null;
        },
        serviceRows: () => {
            const service = serviceStatus();
            // No login-time service is a choice, not a fault.
            return service.installed ? serviceHealthChecks(service) : [];
        },
    };
};

const pass = (id: string, detail: string): HealthCheck => ({ id, state: 'pass', detail });
const bad = (id: string, state: 'warn' | 'fail', code: string, detail: string, fix: string): HealthCheck =>
    ({ id, state, code, detail, fix });

const listenerCheck = (listener: ReturnType<StatusDeps['listener']>, version: string): HealthCheck => {
    if (!listener) return bad('listener', 'fail', 'listener-down', 'listener not running — the phone cannot reach agent sessions', RESTART);
    if (listener.version !== version) {
        return bad('listener', 'warn', 'listener-stale',
            `listener (pid ${listener.pid}) runs ${listener.version ?? 'an unknown version'}, installed is ${version}`, RESTART);
    }
    return pass('listener', `listener running (pid ${listener.pid}, v${listener.version})`);
};

const serviceCheck = (rows: ServiceHealthRow[]): HealthCheck[] => {
    if (rows.length === 0) return [];
    const broken = rows.filter((row) => row.state !== 'pass');
    if (broken.length === 0) return [pass('service', 'login-time service installed')];
    const failed = broken.some((row) => row.state === 'fail');
    // Registered but down is a restart; anything else the install writes again.
    const down = !failed && broken.every((row) => row.label.includes('not running'));
    return [bad('service', failed ? 'fail' : 'warn', 'service-unhealthy',
        broken.map((row) => row.label).join('; '), down ? RESTART : 'hwip listener --install-service')];
};

/** The server's view: it answers, takes the key, and lists this computer online under its own key. */
const serverChecks = async (deps: StatusDeps, listening: boolean): Promise<HealthCheck[]> => {
    const refused = deps.apiProblem();
    if (refused) {
        return [bad('server', 'fail', 'api-url-invalid', refused, 'fix "baseUrl" in ~/.hwip/config.json or HWIP_BASE_URL')];
    }
    let devices: StatusDevice[];
    try {
        devices = await deps.listDevices();
    } catch (err) {
        const status = (err as { status?: number }).status;
        const why = err instanceof Error ? err.message : String(err);
        return status === 401 || status === 403
            ? [bad('server', 'fail', 'api-key-rejected', `the server rejected the API key: ${why}`, 'hwip login')]
            : [bad('server', 'fail', 'server-unreachable', `no usable answer from the server: ${why}`, 'check the network and proxy, then: hwip verify --ping')];
    }
    const checks = [pass('server', 'server reachable, API key accepted')];
    const own = devices.find((d) => d.deviceId === deps.deviceId());
    if (!own) {
        return [...checks, bad('device', 'warn', 'device-unregistered', 'this computer is not in the account\'s device list', RESTART)];
    }
    const seen = own.lastSeenAt ? ` (last seen ${own.lastSeenAt})` : '';
    // A listener that is down is already reported; offline then says nothing new.
    checks.push(listening && own.isOnline === false
        ? bad('device', 'fail', 'listener-offline', `the listener runs, but the server has this computer offline${seen}`, RESTART)
        : pass('device', `this computer is ${own.isOnline ? 'online' : 'offline'} for the server${seen}`));
    let local: string | null;
    try {
        local = deps.localPublicKey();
    } catch (err) {
        return [...checks, bad('device-key', 'fail', 'key-unreadable', err instanceof Error ? err.message : String(err),
            `move ~/.hwip/device-keys.json aside, then: ${RESTART}`)];
    }
    if (!own.publicKey) {
        checks.push(bad('device-key', 'warn', 'device-unregistered', 'the server holds no key for this computer', RESTART));
    } else if (local !== own.publicKey) {
        checks.push(bad('device-key', 'fail', 'key-mismatch',
            local ? 'the server holds another key for this computer — messages sealed for it cannot be read here'
                : 'the server holds a key for this computer, but there is none here',
            `${RESTART} (if the key stays: hwip login, then restart again)`));
    } else {
        checks.push(pass('device-key', 'device key matches the server'));
    }
    return checks;
};

export const collectStatus = async (deps: StatusDeps): Promise<HealthCheck[]> => {
    const checks: HealthCheck[] = [];
    const ignored = deps.configProblem();
    if (ignored) checks.push(bad('config', 'fail', 'config-ignored', ignored, 'fix ~/.hwip/config.json, or move it aside'));
    const loggedIn = !!deps.apiKey();
    checks.push(loggedIn ? pass('login', 'API key set') : bad('login', 'fail', 'not-logged-in', 'no API key', 'hwip login'));
    const listener = deps.listener();
    checks.push(listenerCheck(listener, deps.version), ...serviceCheck(deps.serviceRows()));
    if (loggedIn) checks.push(...await serverChecks(deps, listener !== null));
    return checks;
};

const MARK = { pass: '✓', warn: '!', fail: '✗' } as const;

export const runStatus = async (args: Record<string, string | boolean>, deps: StatusDeps = statusDeps(args)): Promise<number> => {
    const key = deps.apiKey();
    // An error quoted from fetch or the server can carry the key or a proxy password.
    const clean = (text: string) => redactSecrets(key ? text.split(key).join('***') : text);
    const checks = (await collectStatus(deps)).map((c) => ({ ...c, detail: clean(c.detail) }));
    const healthy = !checks.some((c) => c.state === 'fail');
    if (flagOn(args, 'json')) {
        console.log(JSON.stringify({ version: deps.version, healthy, checks }, null, 2));
    } else {
        console.log(`\n  Hwip status — v${deps.version}\n`);
        for (const c of checks) {
            console.log(`    ${MARK[c.state]} ${c.detail}${c.code ? ` [${c.code}]` : ''}`);
            if (c.fix) console.log(`        fix: ${c.fix}`);
        }
        console.log('');
    }
    return healthy ? 0 : 1;
};

export const handleStatus = (args: Record<string, string | boolean>): Promise<number> => runStatus(args);
