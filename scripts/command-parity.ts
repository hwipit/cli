/**
 * command-parity — does the phone's menu hold everything the agent's own menu holds?
 *
 *   npx tsx scripts/command-parity.ts --cwd <folder> [--refresh] [--agent claude|codex]
 *   npx tsx scripts/command-parity.ts --cwd <folder> --print-builtins   (rows to paste into src/agent-builtins.ts after an agent update)
 *
 * For each agent it reads the agent's own TUI menu in <folder> (`src/menu-reference.ts`, cached per
 * agent version and folder; --refresh reads it again) and compares it with what the listener answers
 * a session of that agent in that folder. One line per agent and sigil, one line per missing or
 * undescribed entry, and `gaps=<n>` last: entries the agent lists that the phone would not, plus
 * entries the phone lists without the description the agent shows — less the floor: rows no file on
 * this machine names (`FLOOR`), counted on a `floor=<n>` line of their own with a reason line each.
 * Rows the phone leaves out on purpose are counted on an `excluded` line, never as passing.
 */
import { homedir } from 'os';
import { resolve } from 'path';
import { AGENT_BUILTINS } from '../src/agent-builtins.js';
import { commandsForSession } from '../src/command-scan.js';
import { menuReference, type MenuSigil } from '../src/menu-reference.js';

/**
 * Kinds of row no file on this machine names, so the listener cannot list them (measured 2026-12-18):
 * the floor. They are counted apart from the gaps (user decision 2026-12-18), never hidden.
 */
const FLOOR: Array<{ agent: string; why: string; test: (label: string, tag?: string) => boolean }> = [
    { agent: 'claude', why: 'skills an MCP server serves (plugin_<server>:)', test: (label) => /^\/plugin_[^:]+:/.test(label) },
    { agent: 'claude', why: 'synced skills the agent renames (anthropic-skills:), no rule on disk', test: (label) => label.startsWith('/anthropic-skills:') },
    // Registered at runtime by a plugin hook (agent-config plan-pulse, measured 2026-12-18): no command file.
    { agent: 'claude', why: 'commands a plugin hook registers at runtime', test: (label) => label === '/orch-board' },
    { agent: 'codex', why: 'connector apps of the account ([App])', test: (_label, tag) => tag === 'App' },
];

/** Ends the session from a phone tap — left out of the menu on purpose. */
const EXCLUDED = new Set(['/exit', '/quit', '/logout']);

interface PhoneEntry {
    name: string;
    description?: string;
    display?: string;
    source?: string;
}

const args = process.argv.slice(2);
const flag = (name: string) => args.includes(name);
const value = (name: string) => {
    const i = args.indexOf(name);
    return i >= 0 ? args[i + 1] : undefined;
};
const cwd = resolve(value('--cwd') ?? process.cwd());
const only = value('--agent');

/** What the listener answers a session of `agent` in `cwd` — the same call the sealed `commands.request` makes. */
const phoneEntries = (agent: string): PhoneEntry[] => commandsForSession(agent, cwd, homedir());

/** The label the agent's menu shows for a phone entry, so the two lists compare like for like. */
const labelOf = (entry: PhoneEntry, sigil: MenuSigil): string => {
    if (sigil === '/') return entry.name.startsWith('/') ? entry.name : `/${entry.name}`;
    if (entry.display) return entry.display;
    const bare = entry.name.replace(/^\$/, '');
    const colon = bare.indexOf(':');
    return colon < 0 ? bare : `${bare.slice(colon + 1)} (${bare.slice(0, colon)})`;
};

/** `2.1.332 (Claude Code)` / `codex-cli 0.178.0` → the version number alone. */
const versionOf = (reported: string): string => reported.split(' ').find((word) => /^\d+\.\d+/.test(word)) ?? reported;

/** A builtin's description without what changes by account or moment: free-run counters, the current model. */
const steady = (description: string): string =>
    description
        .replace(/^\d+ free (left )?(\/\S+ )?· /, '')
        .replace(/\s*\((currently )?(Opus|Sonnet|Haiku|Fable)[^)]*\)/g, '')
        .trim();

const MENUS: Array<{ agent: string; bin: string; sigil: MenuSigil; step: number }> = [
    { agent: 'claude', bin: 'claude', sigil: '/', step: 20 },
    { agent: 'codex', bin: 'codex', sigil: '/', step: 6 },
    { agent: 'codex', bin: 'codex', sigil: '$', step: 6 },
];

const main = async () => {
    let gaps = 0;
    let floored = 0;
    const builtins: Record<string, { version: string; commands: Array<{ name: string; description: string }> }> = {};
    for (const menu of MENUS) {
        if (only && menu.agent !== only) continue;
        const reference = await menuReference({ ...menu, cwd, refresh: flag('--refresh') });
        const phone = phoneEntries(menu.agent).filter((e) => menu.sigil === '$' ? e.name.startsWith('$') : !e.name.startsWith('$'));
        const byLabel = new Map(phone.map((e) => [labelOf(e, menu.sigil), e]));
        // The agent cuts a long label to fit (`agent-cost-report (claude...`): match it by what is left.
        const find = (label: string): PhoneEntry | undefined => {
            if (!label.endsWith('...')) return byLabel.get(label);
            const head = label.slice(0, -3);
            return [...byLabel].find(([shown]) => shown.startsWith(head))?.[1];
        };
        const floor = new Map<string, string[]>();
        const missing: string[] = [];
        const undescribed: string[] = [];
        const excluded: string[] = [];
        for (const row of reference.entries) {
            if (EXCLUDED.has(row.label)) {
                excluded.push(row.label);
                continue;
            }
            const entry = find(row.label);
            if (!entry) {
                missing.push(row.tag ? `${row.label} [${row.tag}]` : row.label);
                const kind = FLOOR.find((f) => f.agent === menu.agent && f.test(row.label, row.tag));
                if (kind) floor.set(kind.why, [...(floor.get(kind.why) ?? []), row.label]);
            }
            else if (row.description && !entry.description) undescribed.push(row.label);
        }
        const head = `${menu.agent} ${menu.sigil} ${reference.version}`;
        if (menu.sigil === '/') {
            // The whole table, not just what it lacks: every row no file names, measured without the table itself.
            const onDisk = new Set(phone.filter((e) => e.source !== 'builtin').map((e) => labelOf(e, menu.sigil)));
            const rows = reference.entries.filter(
                (row) =>
                    !EXCLUDED.has(row.label) &&
                    // A label the agent cut to fit names a skill, never one of its own short commands.
                    !row.label.endsWith('...') &&
                    !onDisk.has(row.label) &&
                    !FLOOR.some((f) => f.agent === menu.agent && f.test(row.label, row.tag)),
            );
            builtins[menu.agent] = {
                version: versionOf(reference.version),
                commands: rows.map((row) => ({ name: row.label.slice(1), description: steady(row.description) })),
            };
        }
        console.log(`${head} reference=${reference.entries.length} phone=${phone.length} missing=${missing.length} undescribed=${undescribed.length} excluded=${excluded.length}`);
        for (const label of missing) console.log(`  missing ${label}`);
        for (const label of undescribed) console.log(`  undescribed ${label}`);
        if (excluded.length > 0) console.log(`  excluded ${excluded.join(' ')}`);
        for (const [why, labels] of floor) console.log(`  floor ${labels.length} of the missing: ${why}`);
        const table = AGENT_BUILTINS[menu.agent]?.version;
        if (menu.sigil === '/' && table && versionOf(reference.version) !== table) {
            console.log(`  stale builtins table ${table} — installed ${reference.version}; regenerate with --print-builtins`);
        }
        const floorCount = [...floor.values()].reduce((sum, labels) => sum + labels.length, 0);
        floored += floorCount;
        gaps += missing.length - floorCount + undescribed.length;
    }
    if (flag('--print-builtins')) {
        console.log(JSON.stringify(builtins, null, 1));
        return;
    }
    console.log(`floor=${floored}`);
    console.log(`gaps=${gaps}`);
};

main().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(2);
});
