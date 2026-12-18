/**
 * command-parity — does the phone's menu hold everything the agent's own menu holds?
 *
 *   npx tsx scripts/command-parity.ts --cwd <folder> [--refresh] [--agent claude|codex]
 *
 * For each agent it reads the agent's own TUI menu in <folder> (`src/menu-reference.ts`, cached per
 * agent version and folder; --refresh reads it again) and compares it with what the listener answers
 * a session of that agent in that folder. One line per agent and sigil, one line per missing or
 * undescribed entry, and `gaps=<n>` last: entries the agent lists that the phone would not, plus
 * entries the phone lists without the description the agent shows. Rows the phone leaves out on
 * purpose are counted on an `excluded` line, never as passing.
 */
import { homedir } from 'os';
import { resolve } from 'path';
import { commandsForSession } from '../src/command-scan.js';
import { menuReference, type MenuSigil } from '../src/menu-reference.js';

/**
 * Kinds of row no file on this machine names, so the listener cannot list them (measured 2026-12-18).
 * They still count as gaps; the line only says why they are left.
 */
const FLOOR: Array<{ agent: string; why: string; test: (label: string, tag?: string) => boolean }> = [
    { agent: 'claude', why: 'skills an MCP server serves (plugin_<server>:)', test: (label) => /^\/plugin_[^:]+:/.test(label) },
    { agent: 'claude', why: 'synced skills the agent renames (anthropic-skills:), no rule on disk', test: (label) => label.startsWith('/anthropic-skills:') },
    { agent: 'codex', why: 'connector apps of the account ([App])', test: (_label, tag) => tag === 'App' },
];

/** Ends the session from a phone tap — left out of the menu on purpose. */
const EXCLUDED = new Set(['/exit', '/quit', '/logout']);

interface PhoneEntry {
    name: string;
    description?: string;
    display?: string;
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

const MENUS: Array<{ agent: string; bin: string; sigil: MenuSigil; step: number }> = [
    { agent: 'claude', bin: 'claude', sigil: '/', step: 20 },
    { agent: 'codex', bin: 'codex', sigil: '/', step: 6 },
    { agent: 'codex', bin: 'codex', sigil: '$', step: 6 },
];

const main = async () => {
    let gaps = 0;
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
        console.log(`${head} reference=${reference.entries.length} phone=${phone.length} missing=${missing.length} undescribed=${undescribed.length} excluded=${excluded.length}`);
        for (const label of missing) console.log(`  missing ${label}`);
        for (const label of undescribed) console.log(`  undescribed ${label}`);
        if (excluded.length > 0) console.log(`  excluded ${excluded.join(' ')}`);
        for (const [why, labels] of floor) console.log(`  floor ${labels.length} of the missing: ${why}`);
        gaps += missing.length + undescribed.length;
    }
    console.log(`gaps=${gaps}`);
};

main().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(2);
});
