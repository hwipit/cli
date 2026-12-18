import { execFileSync } from 'child_process';
import { createHash } from 'crypto';
import { readFileSync, writeFileSync } from 'fs';
import { homedir } from 'os';
import { join } from 'path';
import { ensurePrivateDir } from './private-files.js';

/**
 * The reference a phone menu is measured against: what the agent's own TUI lists when the user types
 * a sigil. It is read off the screen, so it is whatever the installed agent shows — builtins, bundled
 * and synced skills, plugins, the folder's own skills — with no list of ours in between.
 *
 * Dev tooling only (`scripts/command-parity.ts`). It starts the agent in a tmux server of its own
 * (`-L hwip-parity-<pid>`), which the listener never scans, and the agent's own startup hooks run as
 * they would for any session. Never call it from the listener.
 */

export type MenuSigil = '/' | '$';

export interface MenuReferenceEntry {
    /** What the row shows first: the token for `/` (`/clear`), the display name for codex `$` (`2026 (claude-mem)`). */
    label: string;
    description: string;
    /** codex `$` rows carry a kind tag: `Skill`, `App`. */
    tag?: string;
}

export interface MenuReference {
    agent: string;
    version: string;
    cwd: string;
    sigil: MenuSigil;
    at: string;
    entries: MenuReferenceEntry[];
}

const SLASH_ROW = /^\s*(?:❯|›|>)?\s*(\/\S+)(?:\s{2,}(.*))?\s*$/;
const TAGGED_ROW = /^\s*(?:❯|›|>)?\s*(\S.*?)\s{2,}\[([A-Za-z]+)\]\s*(.*)$/;

/** Rows of one screen capture. A `/` row is the token then the description; a `$` row is the label, a `[Tag]`, then the description. */
export const parseMenuRows = (screen: string, sigil: MenuSigil): MenuReferenceEntry[] => {
    const rows: MenuReferenceEntry[] = [];
    for (const line of screen.split('\n')) {
        if (sigil === '/') {
            const m = SLASH_ROW.exec(line);
            if (m) rows.push({ label: m[1], description: (m[2] ?? '').trim() });
            continue;
        }
        const m = TAGGED_ROW.exec(line);
        if (m) rows.push({ label: m[1].trim(), tag: m[2], description: m[3].trim() });
    }
    return rows;
};

/** The row count a menu says it has past the visible rows (claude's `↓ 298 more`), or undefined when it does not say. */
export const moreCount = (screen: string): number | undefined => {
    const m = /↓\s*(\d+)\s+more/.exec(screen);
    return m ? Number(m[1]) : undefined;
};

/** Folds one more capture into `seen`, first description wins. Returns how many labels were new. */
export const mergeRows = (seen: Map<string, MenuReferenceEntry>, rows: MenuReferenceEntry[]): number => {
    let added = 0;
    for (const row of rows) {
        if (seen.has(row.label)) continue;
        seen.set(row.label, row);
        added += 1;
    }
    return added;
};

/** Where a reference is kept: one file per agent, version, folder and sigil, so a new version or folder never reuses an old one. */
export const referencePath = (agent: string, version: string, cwd: string, sigil: MenuSigil, cacheDir = join(homedir(), '.cache', 'hwip', 'menu-reference')): string => {
    const key = createHash('sha1').update(JSON.stringify([agent, version, cwd, sigil])).digest('hex').slice(0, 16);
    return join(cacheDir, `${agent}-${key}.json`);
};

export const agentVersion = (bin: string): string =>
    execFileSync(bin, ['--version'], { encoding: 'utf-8', timeout: 20_000 }).trim().split('\n')[0];

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

interface ScrapeOptions {
    agent: string;
    bin: string;
    cwd: string;
    sigil: MenuSigil;
    /** Rows the menu moves per page; below its visible height so no row is skipped. */
    step: number;
}

/** Captures the agent's menu by paging through it until three captures in a row add nothing. */
const scrape = async ({ bin, cwd, sigil, step }: ScrapeOptions): Promise<MenuReferenceEntry[]> => {
    const server = `hwip-parity-${process.pid}`;
    const tmux = (...args: string[]) => execFileSync('tmux', ['-L', server, ...args], { encoding: 'utf-8' });
    tmux('new-session', '-d', '-s', 'm', '-x', '220', '-y', '60', '-c', cwd, bin);
    try {
        const ready = Date.now() + 40_000;
        // Ready = the prompt, and no update question, on two captures in a row: a single frame can be mid-draw.
        for (let steady = 0; steady < 2; ) {
            const screen = tmux('capture-pane', '-p', '-t', 'm');
            if (/trust this folder|Do you trust/i.test(screen)) throw new Error(`${bin} asks to trust ${cwd} — trust it once by hand, then rerun`);
            // codex asks to update before its prompt; `esc` skips this once and changes no setting.
            const updatePrompt = /Update now/.test(screen);
            if (updatePrompt && /esc skip/.test(screen)) tmux('send-keys', '-t', 'm', 'Escape');
            steady = !updatePrompt && /^\s*(❯|›)\s/m.test(screen) ? steady + 1 : 0;
            if (Date.now() > ready) throw new Error(`${bin} showed no prompt in 40s`);
            await sleep(1_000);
        }
        await sleep(3_000);
        tmux('send-keys', '-t', 'm', sigil);
        const shown = Date.now() + 15_000;
        let first = tmux('capture-pane', '-p', '-t', 'm');
        while (parseMenuRows(first, sigil).length === 0) {
            // An empty reference would let an empty phone list pass.
            if (Date.now() > shown) throw new Error(`${bin} showed no ${sigil} menu rows in 15s; screen ends:\n${first.trimEnd().split('\n').slice(-12).join('\n')}`);
            await sleep(500);
            first = tmux('capture-pane', '-p', '-t', 'm');
        }
        const seen = new Map<string, MenuReferenceEntry>();
        const more = moreCount(first);
        const expected = more === undefined ? undefined : parseMenuRows(first, sigil).length + more;
        for (let stale = 0, round = 0; stale < 3 && round < 400; round += 1) {
            stale = mergeRows(seen, parseMenuRows(tmux('capture-pane', '-p', '-t', 'm'), sigil)) > 0 ? 0 : stale + 1;
            for (let i = 0; i < step; i += 1) tmux('send-keys', '-t', 'm', 'Down');
            await sleep(200);
        }
        tmux('send-keys', '-t', 'm', 'C-u');
        // A reference that stopped short would let a short phone list pass.
        if (expected !== undefined && seen.size < expected) throw new Error(`${bin} menu paging stopped at ${seen.size} of ${expected} rows`);
        return [...seen.values()];
    } finally {
        try {
            tmux('kill-server');
        } catch {
            // already gone
        }
    }
};

/** The menu `agent` shows in `cwd` for `sigil`, read from the cache unless `refresh` or the installed version moved. */
export const menuReference = async (options: ScrapeOptions & { refresh?: boolean; cacheDir?: string }): Promise<MenuReference> => {
    const version = agentVersion(options.bin);
    const path = referencePath(options.agent, version, options.cwd, options.sigil, options.cacheDir);
    if (!options.refresh) {
        try {
            return JSON.parse(readFileSync(path, 'utf-8')) as MenuReference;
        } catch {
            // not captured yet
        }
    }
    const entries = await scrape(options);
    const reference: MenuReference = { agent: options.agent, version, cwd: options.cwd, sigil: options.sigil, at: new Date().toISOString(), entries };
    // The reference names the user's own skills: keep it out of other users' reach.
    ensurePrivateDir(join(path, '..'));
    writeFileSync(path, JSON.stringify(reference, null, 1), { mode: 0o600 });
    return reference;
};
