// `hwip status`: is this computer reachable from the phone, and if not, what
// to run. Read-only — no key pair, file or server row is created or changed.

import { readFileSync } from 'fs';
import { homedir } from 'os';
import { join } from 'path';
import { detectAgents } from './agents.js';
import { flagOn } from './args.js';
import { fetchLatest, isNewer } from './check-update.js';
import { configIgnoredBecause, keyIsFromFile, loadConfig, resolveBaseUrl, resolvedEnv, VERSION } from './config.js';
import { readStoredDevicePublicKey } from './crypto.js';
import { HwipHook } from './hwip-hook.js';
import { findInstalls, type Install } from './installs.js';
import { listenerDeviceId } from './listener-device-id.js';
import { isListenerPid, resolveCliPath, runningListenerPid, runningListenerVersion } from './listener-process.js';
import { serviceHealthChecks, serviceStatus, type ServiceHealthRow } from './listener-service.js';
import { redactSecrets } from './redact.js';
import { claudeHasHwip } from './verify.js';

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
    /** The login-time service starts another build than this one: a restart would bring that one back. */
    serviceElsewhere: () => boolean;
    installs: () => Install[];
    latestVersion: () => Promise<string | null>;
    /** The Claude Code plugin, or null without Claude Code. `pin`: the CLI version its npx fallback runs. */
    plugin: () => { installed: boolean; pin?: string } | null;
}

/** Exported for tests. */
export const claudePlugin = (
    home: string = homedir(),
    hasClaude: boolean = detectAgents().some((a) => a.id === 'claude' && a.detected),
): ReturnType<StatusDeps['plugin']> => {
    if (!hasClaude) return null;
    if (!claudeHasHwip(home)) return { installed: false };
    try {
        const { plugins } = JSON.parse(readFileSync(join(home, '.claude', 'plugins', 'installed_plugins.json'), 'utf-8')) as
            { plugins?: Record<string, { installPath?: string } | { installPath?: string }[]> };
        const entry = [plugins?.['hwip@hwip']].flat()[0];
        // No path is no plugin file: joining '' would read from whatever directory this runs in.
        if (!entry?.installPath) return { installed: true };
        const launcher = readFileSync(join(entry.installPath, 'scripts', 'hwip-mcp.sh'), 'utf-8');
        return { installed: true, pin: /^HWIP_CLI_VERSION=([\w.-]+)/m.exec(launcher)?.[1] };
    } catch {
        // A bare MCP registration, or a plugin that pins nothing: installed, with no pin to judge.
        return { installed: true };
    }
};

const SERVER_TIMEOUT_MS = 8_000;
const RESTART = 'hwip listener --restart';
/** Registers the login-time service for this build and starts it — also one launchd has unloaded, which `--restart` cannot. */
const REGISTER = 'hwip listener --install-service';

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
        serviceElsewhere: () => {
            const service = serviceStatus();
            return service.installed && service.cliPath !== resolveCliPath();
        },
        installs: () => findInstalls(),
        latestVersion: () => fetchLatest('@hwip/cli', SERVER_TIMEOUT_MS),
        plugin: () => claudePlugin(),
    };
};

const pass = (id: string, detail: string): HealthCheck => ({ id, state: 'pass', detail });
const bad = (id: string, state: 'warn' | 'fail', code: string, detail: string, fix: string): HealthCheck =>
    ({ id, state, code, detail, fix });

const listenerCheck = (listener: ReturnType<StatusDeps['listener']>, version: string, restart: string, start: string): HealthCheck => {
    if (!listener) return bad('listener', 'fail', 'listener-down', 'listener not running — the phone cannot reach agent sessions', start);
    if (listener.version !== version) {
        return bad('listener', 'warn', 'listener-stale',
            `listener (pid ${listener.pid}) runs ${listener.version ?? 'an unknown version'}, installed is ${version}`, restart);
    }
    return pass('listener', `listener running (pid ${listener.pid}, v${listener.version})`);
};

/** A failing unit needs only a restart, unless something about its registration is broken too. */
const onlyFailing = (rows: ServiceHealthRow[]): boolean =>
    rows.some((row) => row.failing) && !rows.some((row) => row.state === 'fail');

const serviceCheck = (rows: ServiceHealthRow[], restart: string): HealthCheck[] => {
    if (rows.length === 0) return [];
    const broken = rows.filter((row) => row.state !== 'pass');
    if (broken.length === 0) return [pass('service', 'login-time service installed')];
    return [bad('service', broken.some((row) => row.state === 'fail') ? 'fail' : 'warn', 'service-unhealthy',
        broken.map((row) => row.label).join('; '), onlyFailing(rows) ? restart : REGISTER)];
};

/** The server's view: it answers, takes the key, and lists this computer online under its own key. */
const serverChecks = async (deps: StatusDeps, listening: boolean, restart: string): Promise<HealthCheck[]> => {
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
        return [...checks, bad('device', 'warn', 'device-unregistered', 'this computer is not in the account\'s device list', restart)];
    }
    const seen = own.lastSeenAt ? ` (last seen ${own.lastSeenAt})` : '';
    // A listener that is down is already reported; offline then says nothing new.
    checks.push(listening && own.isOnline === false
        ? bad('device', 'fail', 'listener-offline', `the listener runs, but the server has this computer offline${seen}`, restart)
        : pass('device', `this computer is ${own.isOnline ? 'online' : 'offline'} for the server${seen}`));
    let local: string | null;
    try {
        local = deps.localPublicKey();
    } catch (err) {
        return [...checks, bad('device-key', 'fail', 'key-unreadable', err instanceof Error ? err.message : String(err),
            `move ~/.hwip/device-keys.json aside, then: ${restart}`)];
    }
    if (!own.publicKey) {
        checks.push(bad('device-key', 'warn', 'device-unregistered', 'the server holds no key for this computer', restart));
    } else if (local !== own.publicKey) {
        checks.push(bad('device-key', 'fail', 'key-mismatch',
            local ? 'the server holds another key for this computer — messages sealed for it cannot be read here'
                : 'the server holds a key for this computer, but there is none here',
            `${restart} (if the key stays: hwip login, then restart again)`));
    } else {
        checks.push(pass('device-key', 'device key matches the server'));
    }
    return checks;
};

const installCheck = (installs: Install[]): HealthCheck[] => {
    if (installs.length < 2) return [];
    const list = installs.map((i) => `${i.bin} (v${i.version ?? '?'}${i.current ? ', running' : ''})`).join(', ');
    const remove = installs.filter((i) => !i.current).map((i) => (i.prefix
        ? `npm uninstall -g --prefix ${i.prefix} @hwip/cli`
        : i.kind === 'brew' ? 'brew uninstall hwip' : `remove ${i.bin}`));
    return [bad('installs', 'warn', 'multiple-installs', `several hwip installs: ${list}`, `keep one; for the others: ${remove.join(' ; ')}`)];
};

const releaseCheck = (latest: string | null, version: string): HealthCheck => {
    if (!latest) return bad('release', 'warn', 'registry-unreachable', 'could not ask npm for the newest version', 'check the network, then: hwip check-update');
    return isNewer(latest, version)
        ? bad('release', 'warn', 'update-available', `v${latest} is out, installed is v${version}`, 'hwip update')
        : pass('release', `v${version} is the newest release`);
};

const pluginCheck = (plugin: ReturnType<StatusDeps['plugin']>, version: string): HealthCheck[] => {
    if (!plugin) return [];
    if (!plugin.installed) return [bad('plugin', 'warn', 'plugin-missing', 'Claude Code has no hwip plugin', 'hwip install --only claude')];
    if (plugin.pin && isNewer(version, plugin.pin)) {
        return [bad('plugin', 'warn', 'plugin-pin-stale', `the Claude Code plugin pins v${plugin.pin}, installed is v${version}`,
            'claude plugin marketplace update hwip && claude plugin update hwip@hwip')];
    }
    return [pass('plugin', 'Claude Code plugin installed')];
};

export const collectStatus = async (deps: StatusDeps): Promise<HealthCheck[]> => {
    const checks: HealthCheck[] = [];
    const ignored = deps.configProblem();
    if (ignored) checks.push(bad('config', 'fail', 'config-ignored', ignored, 'fix ~/.hwip/config.json, or move it aside'));
    const loggedIn = !!deps.apiKey();
    checks.push(loggedIn ? pass('login', 'API key set') : bad('login', 'fail', 'not-logged-in', 'no API key', 'hwip login'));
    const listener = deps.listener();
    const rows = deps.serviceRows();
    // A service that is down (a listener started by hand may still run) cannot be kickstarted either.
    const down = rows.some((row) => row.unloaded);
    const restart = deps.serviceElsewhere() || down ? REGISTER : RESTART;
    // With a service installed and nothing running, launchd may have it unloaded: only registering starts that.
    checks.push(listenerCheck(listener, deps.version, restart, rows.length && !onlyFailing(rows) ? REGISTER : restart), ...serviceCheck(rows, restart));
    // The two network waits run side by side.
    const [server, latest] = await Promise.all([
        loggedIn ? serverChecks(deps, listener !== null, restart) : [],
        deps.latestVersion(),
    ]);
    checks.push(...server, ...pluginCheck(deps.plugin(), deps.version), ...installCheck(deps.installs()), releaseCheck(latest, deps.version));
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
