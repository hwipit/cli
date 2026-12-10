// `hwip update`: update the install this command runs from, with the package manager that put it there, then
// restart the listener on the new build. Other installs are only named — they are not this command's to change.

import { spawnSync } from 'child_process';
import { existsSync } from 'fs';
import { flagOn } from './args.js';
import { fetchLatest, isNewer } from './check-update.js';
import { VERSION } from './config.js';
import { findInstalls, type Install } from './installs.js';
import { isListenerPid, runningListenerPid } from './listener-process.js';
import { serviceLoaded, serviceStatus } from './listener-service.js';

export interface UpdateDeps {
    version: string;
    installs: () => Install[];
    latestVersion: () => Promise<string | null>;
    exists: (file: string) => boolean;
    /** Runs on this terminal; the exit code, non-zero when it could not run. */
    run: (command: string, args: string[]) => number;
    /** A listener runs on its own (no login-time service). */
    listening: () => boolean;
    /** The installed login-time service, the CLI it starts and whether the manager holds it, or null. */
    service: () => { cliPath: string | null; loaded: boolean } | null;
    /** Run through `sudo`: what this process starts would be root's. */
    sudo: () => boolean;
}

const updateDeps = (): UpdateDeps => ({
    version: VERSION,
    installs: () => findInstalls(),
    latestVersion: () => fetchLatest('@hwip/cli'),
    exists: existsSync,
    run: (command, args) => {
        const { status, error } = spawnSync(command, args, { stdio: 'inherit' });
        if (error) console.error(`hwip update: could not run ${command}: ${error.message}`);
        return status ?? 1;
    },
    listening: () => {
        const pid = runningListenerPid();
        return pid !== null && isListenerPid(pid);
    },
    service: () => {
        const status = serviceStatus();
        return status.installed ? { cliPath: status.cliPath, loaded: serviceLoaded() } : null;
    },
    sudo: () => process.getuid?.() === 0 && !!process.env.SUDO_UID,
});

interface Plan {
    update: string[];
    /** The updated build's CLI, to run `listener …` with. */
    cli: string[];
    /** Where a login-time service has to point for a restart to load that build; null when no path survives an update. */
    servicePath: string | null;
}

/** How to update `install`, or null when no package manager here owns it. */
const planFor = (install: Install, exists: UpdateDeps['exists']): Plan | null => {
    if (install.kind === 'npm' && install.prefix) {
        // The prefix's own npm: another node's npm on PATH can be a different major, or refuse the engine.
        const own = `${install.prefix}/bin/npm`;
        return {
            update: [exists(own) ? own : 'npm', 'install', '-g', '--prefix', install.prefix, '@hwip/cli@latest'],
            cli: [process.execPath, install.real],
            servicePath: install.real,
        };
    }
    if (install.kind === 'brew') {
        // The Cellar path carries the old version; the link in the brew prefix follows the upgrade.
        const link = `${install.real.slice(0, install.real.indexOf('/Cellar/'))}/bin/hwip`;
        return { update: ['brew', 'upgrade', 'hwip'], cli: [link], servicePath: null };
    }
    return null;
};

export const runUpdate = async (args: Record<string, string | boolean>, deps: UpdateDeps = updateDeps()): Promise<number> => {
    const installs = deps.installs();
    const target = installs.find((i) => i.current);
    const plan = target && planFor(target, deps.exists);
    if (!target || !plan) {
        console.error(`hwip update: ${target ? `${target.bin} is not an npm or Homebrew install (a checkout, npx, pnpm or yarn)` : 'cannot tell where this hwip is installed'} — update it the way you installed it, e.g. npm i -g @hwip/cli, then: hwip listener --restart`);
        return 1;
    }
    for (const other of installs.filter((i) => !i.current)) {
        const how = planFor(other, deps.exists)?.update.join(' ') ?? 'the way it was installed';
        console.log(`hwip update: also installed: ${other.bin} (v${other.version ?? '?'}), left as is — update it with: ${how}`);
    }
    const latest = await deps.latestVersion();
    if (latest && !isNewer(latest, deps.version)) {
        console.log(`hwip update: v${deps.version} is already the newest`);
        return 0;
    }
    if (flagOn(args, 'dry-run')) {
        console.log(`hwip update: would run: ${plan.update.join(' ')}`);
        return 0;
    }
    console.log(`hwip update: ${plan.update.join(' ')}`);
    const [command, ...rest] = plan.update;
    if (deps.run(command, rest) !== 0) {
        console.error('hwip update: the update failed — nothing was restarted');
        return 1;
    }
    // Asked after the install: the listener that runs now is the one still on the old build.
    const service = deps.service();
    // A restart re-runs the paths the service file holds: another install's, or a Cellar version now gone,
    // would bring the old build back. Registering again points it at this one, and is also what loads and
    // starts one the manager does not hold, which `--restart` cannot.
    const action = service && (service.cliPath !== plan.servicePath || !service.loaded) ? '--install-service' : '--restart';
    // A listener started from here would run what the phone sends as root. Said even when none was found:
    // sudo may have swapped HOME, and then this sees root's files, not the user's.
    if (deps.sudo()) {
        console.log(`hwip update: updated. No listener is restarted as root — if one was running, run, without sudo: ${plan.cli.join(' ')} listener ${action}`);
        return 0;
    }
    if (!service && !deps.listening()) return 0;
    const [restarter, ...restartArgs] = [...plan.cli, 'listener', action];
    // The state is read once: a restart that fails all the same is registered again.
    const restarted = deps.run(restarter, restartArgs) === 0
        || (!!service && action === '--restart' && deps.run(restarter, [...restartArgs.slice(0, -1), '--install-service']) === 0);
    if (!restarted) {
        console.error(`hwip update: updated, but the listener did not restart — run: ${plan.cli.join(' ')} listener ${service ? '--install-service' : action}`);
        return 1;
    }
    return 0;
};

export const handleUpdate = (args: Record<string, string | boolean>): Promise<number> => runUpdate(args);
