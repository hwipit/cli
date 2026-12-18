import { closeSync, constants, existsSync, fstatSync, openSync, readFileSync, readdirSync, statSync } from 'fs';
import { dirname, join } from 'path';
import { AGENT_BUILTINS } from './agent-builtins.js';
import { AGENT_SKILL_DIRS } from './agents.js';
import { clip, frontMatterField, yamlNestedField } from './skill-frontmatter.js';

/**
 * Scan the machine's installed agent skills into a name-only catalog.
 *
 * Payload discipline (plan PLAN-13-16-18): paths never leave this machine, so
 * the output carries skill names and nothing else.
 *
 * An entry is the invocation token itself, so it carries whatever prefix the
 * agent registers the skill under (`AGENT_SKILL_PREFIX`, plugin names for Claude
 * Code) — including the `$`/`@` mention sigil of agents that take no slash.
 *
 * Names come from the directory, not from the file — an ASSUMPTION, not a rule
 * the agents enforce: pi resolves a skill's name as `frontmatter.name` and only
 * falls back to the directory (`dist/core/skills.js:244`, pi 0.85.1), and its
 * docs say so outright ("Pi allows skill names to differ from their parent
 * directory"). It holds on every skill measured here — 132/132 under
 * `~/.claude/skills` and the installed plugins (2026-09-13), 12/12 under
 * `~/.agents/skills` (2026-09-13) — and a skill that breaks it shows the user a
 * command that does not run, which is the same as not listing it.
 *
 * Reading the file would buy the real name, and cost a YAML parser this scanner
 * is not equipped to be: 42 of 43 user skills quote their description and one
 * uses a folded scalar, so the regex this replaced shipped the quotes and
 * truncated to an unbalanced one. The file is opened for nothing but its own
 * existence until a divergent skill is actually measured.
 */

export interface AgentCommandEntry {
    /**
     * What the user types to run the skill: after a `/`, unless it starts with a
     * mention sigil (`$`, `@`), which is typed as is — see `AGENT_SKILL_PREFIX`.
     */
    name: string;
}

/** Where a menu entry comes from: the agent itself, the user's home, a plugin, or the session's own folder. */
export type CommandSource = 'builtin' | 'user' | 'plugin' | 'project';

/**
 * One row of a session's menu, as the phone shows it. Unlike the device catalog it carries the
 * description the agent shows, so it travels only sealed to one phone (`commands.request`).
 */
export interface AgentMenuEntry {
    /** The token, as in `AgentCommandEntry.name`. */
    name: string;
    description?: string;
    /** What the agent's menu labels it with, when that is not the token (codex plugin skills). */
    display?: string;
    source: CommandSource;
}

/** A command found on disk: its token and the file that declares it. */
interface Found {
    name: string;
    file: string;
    source: CommandSource;
    /** The plugin it came with, for the label codex gives a plugin skill. */
    plugin?: string;
}

/**
 * What each agent registers its skills as. The catalog exists to be typed into
 * the agent, so it carries the invocation token, not the bare directory name.
 *
 * pi registers `skill:<name>` (`docs/skills.md § Skill Commands`, and
 * `` `skill:${skill.name}` `` in its bundle, pi 0.85.1); typing `/01-plan` in a
 * pi session was observed to abort rather than run the skill (2026-09-13).
 * Claude Code's user skills are `/<name>`; its PLUGIN skills are
 * `/<plugin>:<name>`, so those get their prefix from the install entry instead.
 *
 * codex and opencode do not run skills as slash commands at all. codex takes a
 * `$name` mention (codex-rs `skills/src/selection.rs`; its `/skills` only opens a
 * picker), and opencode 2.0 an `@name` mention (`docs/skills.mdx § Loading`; its
 * `/api/command` lists no skills). Their entries carry that sigil, and a client
 * inserts a name starting with `$` or `@` as typed, without the `/`.
 */
const AGENT_SKILL_PREFIX: Record<string, string> = {
    codex: '$',
    opencode: '@',
    pi: 'skill:',
};

/**
 * Agents that register skills filed under grouping folders — see `scanSkillDir`.
 * opencode walks them too: it lists `~/.claude/skills/synced/<id>/<name>`, which
 * Claude Code itself does not register (`/api/skill`, 2026-10-20).
 */
const AGENT_SKILL_RECURSIVE = new Set(['opencode', 'pi']);

/** agentKind -> skill entries; agents with no skills are omitted. */
export type AgentCommandCatalog = Record<string, AgentCommandEntry[]>;

/** Serialized-catalog budget. Names-only measures ~2KB here; ws frames die at 128KB. */
export const PAYLOAD_LIMIT_BYTES = 64 * 1024;

export interface ScanResult {
    catalog: AgentCommandCatalog;
    /** Skills cut to fit the budget. Non-zero is worth a log line — never shrink silently. */
    dropped: number;
}

/**
 * True when `<dir>/SKILL.md` is a readable file. This is the whole membership
 * test: it rejects non-skill directories, and it rejects dangling symlinks
 * (`~/.agents/skills` had three) because the stat resolves through the link.
 */
const isSkillDir = (dir: string): boolean => {
    try {
        return statSync(join(dir, 'SKILL.md')).isFile();
    } catch {
        return false;
    }
};

/** A directory that is simply not there is not an error — every other one is. */
const isMissing = (err: unknown): boolean => {
    const code = (err as { code?: string })?.code;
    return code === 'ENOENT' || code === 'ENOTDIR';
};

/**
 * Directory entries, or none when the directory does not exist.
 *
 * Anything else — EACCES on a mode-000 skills dir, EIO on a stale network mount
 * — is rethrown rather than read as "no skills". Swallowing it would report an
 * empty catalog and blank the phone's menu, which is precisely the outcome the
 * listener's try/catch keeps the previous catalog to avoid.
 */
const entriesOf = (dir: string): string[] => {
    try {
        return readdirSync(dir);
    } catch (err) {
        if (isMissing(err)) return [];
        throw err;
    }
};

/**
 * How deep below a skills root a `SKILL.md` is still found. pi walks the tree
 * (`loadSkillsFromDirInternal`, `dist/core/skills.js:160`), so a skill filed
 * under a grouping folder is real to it; two levels covers the grouping folders
 * its docs describe without turning a stray checkout into a scan of the disk.
 */
const MAX_SKILL_DEPTH = 3;

/**
 * Skill directory names under `dir`. A directory holding `SKILL.md` IS the
 * skill and is not descended into — that is pi's own rule, and it keeps a
 * skill's bundled fixtures from being read as more skills.
 *
 * `recursive` mirrors the agent: pi groups skills in folders, while Claude Code
 * registers exactly `~/.claude/skills/<name>` — descending there would invent
 * commands out of directories it holds but does not register (`_shared/`).
 */
const scanSkillDir = (dir: string, recursive = false, depth = 1, source: CommandSource = 'user'): Found[] => {
    const found: Found[] = [];
    for (const entry of entriesOf(dir)) {
        if (entry.startsWith('.') || entry === 'node_modules') continue;
        const child = join(dir, entry);
        if (isSkillDir(child)) {
            found.push({ name: entry, file: join(child, 'SKILL.md'), source });
        } else if (recursive && depth < MAX_SKILL_DEPTH) {
            found.push(...scanSkillDir(child, true, depth + 1, source));
        }
    }
    return found;
};

/** A plain JSON object, as opposed to an array, a scalar or null. */
const isObject = (value: unknown): value is Record<string, unknown> =>
    typeof value === 'object' && value !== null && !Array.isArray(value);

/** Largest settings, manifest or skill file read for the menu; no real one comes near it. */
const MENU_FILE_MAX_BYTES = 1024 * 1024;

/**
 * A small regular file's text, or undefined. Project folders are the session's repository, so a
 * file there can be anything: opened without blocking and checked on the open descriptor, a FIFO
 * or a device is never read (a read would stall the listener) and an outsized file is skipped.
 */
export const readSmallText = (file: string, maxBytes = MENU_FILE_MAX_BYTES): string | undefined => {
    let fd: number;
    try {
        fd = openSync(file, constants.O_RDONLY | constants.O_NONBLOCK);
    } catch {
        return undefined;
    }
    try {
        const stat = fstatSync(fd);
        if (!stat.isFile() || stat.size > maxBytes) return undefined;
        return readFileSync(fd, 'utf-8');
    } catch {
        return undefined;
    } finally {
        closeSync(fd);
    }
};

/** The object under `key` in a JSON file, or an empty one when the file is missing, not JSON, or holds another shape there. */
const readJsonObject = (file: string, key: string): Record<string, unknown> => {
    let parsed: unknown;
    try {
        parsed = JSON.parse(readSmallText(file) ?? '');
    } catch {
        return {};
    }
    const value = isObject(parsed) ? parsed[key] : undefined;
    return isObject(value) ? value : {};
};

/**
 * Plugin keys Claude Code loads: `enabledPlugins[key] === true` in the user's
 * `~/.claude/settings.json`. Installed is not enabled — a key set to `false`, or
 * absent, registers nothing (`claude -p` init `slash_commands`, 2026-10-20: 71
 * skills of two disabled plugins and one unlisted plugin were missing). A
 * project's own settings can enable more, but the catalog is device-level.
 */
const enabledClaudePlugins = (home: string): Set<string> => {
    const enabled = readJsonObject(join(home, '.claude', 'settings.json'), 'enabledPlugins');
    return new Set(Object.entries(enabled).filter(([, on]) => on === true).map(([key]) => key));
};

/** Claude Code settings files a project folder carries, the local one last so it wins. */
const projectSettingsFiles = (folder: string): string[] => [
    join(folder, '.claude', 'settings.json'),
    join(folder, '.claude', 'settings.local.json'),
];

/** Skills the settings turn `off` (`skillOverrides`); Claude Code leaves them out of its menu. */
const skillsTurnedOff = (settingsFiles: string[]): Set<string> => {
    const overrides: Record<string, unknown> = {};
    for (const file of settingsFiles) Object.assign(overrides, readJsonObject(file, 'skillOverrides'));
    return new Set(Object.entries(overrides).filter(([, value]) => value === 'off').map(([name]) => name));
};

/**
 * Skills claude.ai syncs down: `~/.claude/skills/synced/<bucket>/manifest.json` lists them, one
 * bucket per account, the newest written being the signed-in one (an ASSUMPTION — two buckets here,
 * the newer one's skills are the ones Claude Code 2.1.332 shows). A skill a plugin backs is
 * registered as `<name>:<name>`, the rest by name.
 */
const scanSyncedSkills = (home: string): Found[] => {
    const root = join(home, '.claude', 'skills', 'synced');
    let newest: { dir: string; at: number; skills: unknown[] } | undefined;
    for (const bucket of entriesOf(root)) {
        if (bucket.startsWith('.')) continue;
        let manifest: unknown;
        try {
            manifest = JSON.parse(readSmallText(join(root, bucket, 'manifest.json')) ?? '');
        } catch {
            continue;
        }
        if (!isObject(manifest) || !Array.isArray(manifest.skills)) continue;
        const at = typeof manifest.lastUpdated === 'number' ? manifest.lastUpdated : 0;
        if (!newest || at > newest.at) newest = { dir: join(root, bucket), at, skills: manifest.skills };
    }
    if (!newest) return [];
    const found: Found[] = [];
    for (const skill of newest.skills) {
        if (!isObject(skill) || typeof skill.name !== 'string' || !skill.name || skill.name.includes('/')) continue;
        const dir = join(newest.dir, skill.name);
        if (!isSkillDir(dir)) continue;
        const name = skill.source === 'plugin' ? `${skill.name}:${skill.name}` : skill.name;
        found.push({ name, file: join(dir, 'SKILL.md'), source: 'user' });
    }
    return found;
};

/** Command files of a plugin: `<installPath>/commands/<name>.md`. */
const scanCommandFiles = (dir: string, source: CommandSource): Found[] =>
    entriesOf(dir)
        .filter((entry) => entry.endsWith('.md') && !entry.startsWith('.'))
        .map((entry) => ({ name: entry.slice(0, -'.md'.length), file: join(dir, entry), source }));

/**
 * Plugin commands are `<installPath>/skills/<name>/SKILL.md` and
 * `<installPath>/commands/<name>.md`, both registered as `/<plugin>:<name>`. Only
 * install paths listed in `installed_plugins.json` are scanned — the plugin cache
 * also holds uninstalled marketplace entries (514 of 710 on this machine) that
 * must not appear — and of those only the enabled ones.
 */
const scanClaudePlugins = (home: string, projects: string[] = []): Found[] => {
    const installed = readJsonObject(join(home, '.claude', 'plugins', 'installed_plugins.json'), 'plugins');
    const enabled = enabledClaudePlugins(home);
    // A project's settings turn its plugins on or off for sessions in it, over the user's.
    const projectSwitches: Record<string, unknown> = {};
    for (const folder of [...projects].reverse()) {
        for (const file of projectSettingsFiles(folder)) Object.assign(projectSwitches, readJsonObject(file, 'enabledPlugins'));
    }
    const isOn = (key: string): boolean => (key in projectSwitches ? projectSwitches[key] === true : enabled.has(key));
    const names: Found[] = [];
    for (const [key, installs] of Object.entries(installed)) {
        if (!isOn(key) || !Array.isArray(installs)) continue;
        // Key is `<plugin>@<marketplace>`; the command prefix is the plugin half.
        const plugin = key.split('@')[0];
        for (const install of installs) {
            const installPath = isObject(install) ? install.installPath : undefined;
            if (typeof installPath !== 'string' || !installPath) continue;
            // A project install counts only for sessions in that project.
            const projectPath = isObject(install) && install.scope === 'project' ? install.projectPath : undefined;
            if (typeof projectPath === 'string' && !projects.includes(projectPath)) continue;
            const commands = [
                // A plugin that is one skill keeps it at its root, registered as `/<plugin>:<plugin>`.
                ...(isSkillDir(installPath) ? [{ name: plugin, file: join(installPath, 'SKILL.md'), source: 'plugin' as const }] : []),
                ...scanSkillDir(join(installPath, 'skills'), false, 1, 'plugin'),
                ...scanCommandFiles(join(installPath, 'commands'), 'plugin'),
            ];
            names.push(...commands.map((found) => ({ ...found, name: `${plugin}:${found.name}` })));
        }
    }
    return names;
};

/** The marketplace codex installs account-curated plugins into; a plugin there is on while its install marker is. */
const CODEX_REMOTE_MARKETPLACE = 'openai-curated-remote';

/** `[plugins."<plugin>@<marketplace>"]` tables of `~/.codex/config.toml` that say `enabled = true`. */
const enabledCodexPlugins = (home: string): Set<string> => {
    const text = readSmallText(join(home, '.codex', 'config.toml'));
    if (text === undefined) return new Set();
    const on = new Set<string>();
    let table: string | undefined;
    for (const line of text.split(/\r?\n/)) {
        const header = /^\s*\[plugins\."([^"]+)"\]\s*(#.*)?$/.exec(line);
        if (header) table = header[1];
        else if (/^\s*\[/.test(line)) table = undefined;
        else if (table && /^\s*enabled\s*=\s*true\s*(#.*)?$/.test(line)) on.add(table);
    }
    return on;
};

/** The most recently written version directory of a cached plugin. */
const newestVersion = (pluginDir: string): string | undefined => {
    let newest: { dir: string; mtimeMs: number } | undefined;
    for (const entry of entriesOf(pluginDir)) {
        if (entry.startsWith('.')) continue;
        const dir = join(pluginDir, entry);
        let stat;
        try {
            stat = statSync(dir);
        } catch {
            continue;
        }
        if (stat.isDirectory() && (!newest || stat.mtimeMs > newest.mtimeMs)) newest = { dir, mtimeMs: stat.mtimeMs };
    }
    return newest?.dir;
};

/**
 * Codex plugin skills: `~/.codex/plugins/cache/<marketplace>/<plugin>/<version>/skills/<name>/SKILL.md`,
 * invoked as `$<plugin>:<name>` (seen inserted by codex 0.178.0's `$` menu). A local plugin counts
 * when config.toml enables it; an account-curated one while its install marker is there.
 */
const scanCodexPlugins = (home: string): Found[] => {
    const cache = join(home, '.codex', 'plugins', 'cache');
    const enabled = enabledCodexPlugins(home);
    const found: Found[] = [];
    for (const marketplace of entriesOf(cache)) {
        if (marketplace.startsWith('.')) continue;
        for (const plugin of entriesOf(join(cache, marketplace))) {
            if (plugin.startsWith('.')) continue;
            const pluginDir = join(cache, marketplace, plugin);
            const on = marketplace === CODEX_REMOTE_MARKETPLACE
                ? existsSync(join(pluginDir, '.codex-remote-plugin-install.json'))
                : enabled.has(`${plugin}@${marketplace}`);
            const version = on ? newestVersion(pluginDir) : undefined;
            if (!version) continue;
            for (const skill of scanSkillDir(join(version, 'skills'), false, 1, 'plugin')) {
                found.push({ ...skill, name: `$${plugin}:${skill.name}`, plugin });
            }
        }
    }
    return found;
};

/** Codex custom prompts, `~/.codex/prompts/<name>.md`, run as `/prompts:<name>`. */
const scanCodexPrompts = (home: string): Found[] =>
    scanCommandFiles(join(home, '.codex', 'prompts'), 'user').map((found) => ({ ...found, name: `prompts:${found.name}` }));

/**
 * Folders whose own skills a session in `cwd` sees: `cwd` and its parents up to the repository
 * root (the first holding `.git`), never `homeDir` or above — the home's skills are the user's,
 * scanned already.
 */
const projectFolders = (cwd: string, homeDir: string): string[] => {
    const folders: string[] = [];
    for (let dir = cwd; dir !== homeDir && dir !== dirname(dir); dir = dirname(dir)) {
        folders.push(dir);
        if (existsSync(join(dir, '.git'))) break;
    }
    return folders;
};

/** Most entries the session folders add to one menu: a repository is not trusted to be small. */
export const PROJECT_ENTRIES_MAX = 200;

/** A name with a control character is not a token anyone types, and could end a bracketed paste early. */
const isTypeable = (entry: Found): boolean => !/\p{Cc}/u.test(entry.name);

/** Where each agent reads a project's own skills and commands, relative to a project folder. */
const projectCommands = (agentKind: string, folder: string): Found[] => {
    if (agentKind === 'claude') {
        return [
            ...scanSkillDir(join(folder, '.claude', 'skills'), false, 1, 'project'),
            ...scanCommandFiles(join(folder, '.claude', 'commands'), 'project'),
        ];
    }
    if (agentKind === 'codex') {
        return [join(folder, '.agents', 'skills'), join(folder, '.codex', 'skills')].flatMap((dir) =>
            scanSkillDir(dir, false, 1, 'project').map((skill) => ({ ...skill, name: `$${skill.name}` })),
        );
    }
    return [];
};

/** Byte length of the serialized catalog — the cap the ws frame actually feels. */
const payloadBytes = (catalog: AgentCommandCatalog): number => Buffer.byteLength(JSON.stringify(catalog), 'utf-8');

/**
 * Scan every agent's skill directories into one catalog. A directory that is
 * absent contributes nothing; a directory that exists and cannot be read throws,
 * and the caller keeps its previous catalog rather than publishing an empty one.
 * Dedup is within each agentKind only — the same skill installed for claude and
 * pi legitimately appears in both.
 */
/** One agent's commands found under `homeDir`, first of a name wins. */
const scanAgent = (agentId: string, dirs: string[], homeDir: string, projects: string[] = []): Found[] => {
    const prefix = AGENT_SKILL_PREFIX[agentId] ?? '';
    const recursive = AGENT_SKILL_RECURSIVE.has(agentId);
    const found = dirs.flatMap((dir) =>
        scanSkillDir(join(homeDir, dir), recursive).map((skill) => ({ ...skill, name: `${prefix}${skill.name}` })),
    );
    if (agentId === 'claude') {
        found.push(...scanSyncedSkills(homeDir));
        found.push(...scanCommandFiles(join(homeDir, '.claude', 'commands'), 'user'));
        found.push(...scanClaudePlugins(homeDir, projects));
        const off = skillsTurnedOff([join(homeDir, '.claude', 'settings.json'), ...projects.flatMap(projectSettingsFiles)]);
        return firstOfEachName(found).filter((entry) => !off.has(entry.name));
    }
    if (agentId === 'codex') found.push(...scanCodexPlugins(homeDir), ...scanCodexPrompts(homeDir));
    return firstOfEachName(found);
};

const firstOfEachName = (found: Found[]): Found[] => {
    const seen = new Set<string>();
    return found.filter(isTypeable).filter((entry) => {
        if (seen.has(entry.name)) return false;
        seen.add(entry.name);
        return true;
    });
};

const DESCRIPTION_CACHE_MAX = 4096;

/** Descriptions already read, by file, kept while the file's mtime holds. */
const descriptionCache = new Map<string, { mtimeMs: number; description: string | undefined }>();

/** The label and description codex shows for a skill, from `agents/openai.yaml` beside its SKILL.md. */
const codexInterface = (skillFile: string): { display?: string; description?: string } => {
    const yaml = readSmallText(join(dirname(skillFile), 'agents', 'openai.yaml'));
    if (yaml === undefined) return {};
    return { display: yamlNestedField(yaml, 'interface', 'display_name'), description: yamlNestedField(yaml, 'interface', 'short_description') };
};

/** The description a command file declares, cut to the menu's length. Unreadable reads as none. */
const describe = (file: string): string | undefined => {
    let mtimeMs: number;
    try {
        mtimeMs = statSync(file).mtimeMs;
    } catch {
        return undefined;
    }
    const cached = descriptionCache.get(file);
    if (cached?.mtimeMs === mtimeMs) return cached.description;
    const text = readSmallText(file);
    const declared = text === undefined ? undefined : frontMatterField(text, 'description');
    const description = declared === undefined ? undefined : clip(declared);
    // Bounded: a listener runs for weeks and sees every skill file of every session folder.
    if (descriptionCache.size >= DESCRIPTION_CACHE_MAX) descriptionCache.clear();
    descriptionCache.set(file, { mtimeMs, description });
    return description;
};

/**
 * The menu one session of `agentKind` would show, with descriptions. Sealed to the asking phone
 * only — never put it in the device catalog.
 */
export const commandsForSession = (
    agentKind: string,
    cwd: string,
    homeDir: string,
    options: { project?: boolean } = {},
): AgentMenuEntry[] => {
    const dirs = AGENT_SKILL_DIRS[agentKind];
    if (!dirs) return [];
    // `project: false` (the file view switched off there): nothing of the session's folder is read.
    const folders = options.project === false ? [] : projectFolders(cwd, homeDir);
    const project = folders
        .flatMap((folder) => projectCommands(agentKind, folder))
        .filter(isTypeable)
        .slice(0, PROJECT_ENTRIES_MAX);
    // The folder's settings can turn its own skills off too; Claude Code leaves them out of its menu.
    const off = agentKind === 'claude' ? skillsTurnedOff([join(homeDir, '.claude', 'settings.json'), ...folders.flatMap(projectSettingsFiles)]) : new Set<string>();
    const found = firstOfEachName([...scanAgent(agentKind, dirs, homeDir, folders), ...project]).filter((entry) => !off.has(entry.name));
    // The agent's own commands come last: a skill of the same name replaces the builtin, as in its menu.
    const taken = new Set(found.map((entry) => entry.name));
    const builtins: AgentMenuEntry[] = (AGENT_BUILTINS[agentKind]?.commands ?? [])
        .filter((command) => !taken.has(command.name))
        .map((command) => ({ name: command.name, description: clip(command.description), source: 'builtin' }));
    return [...found.map(({ name, file, source, plugin }) => {
        const shown = agentKind === 'codex' && file.endsWith('SKILL.md') ? codexInterface(file) : {};
        const description = shown.description === undefined ? describe(file) : clip(shown.description);
        // codex labels a plugin skill with no display name of its own as `<name> (<plugin>)`.
        const label = shown.display ?? (plugin ? `${name.slice(plugin.length + 2)} (${plugin})` : undefined);
        const display = label === undefined ? undefined : clip(label);
        return {
            name,
            ...(description === undefined ? {} : { description }),
            ...(display === undefined ? {} : { display }),
            source,
        };
    }), ...builtins];
};

export const scanAgentCommands = (homeDir: string): ScanResult => {
    const catalog: AgentCommandCatalog = {};
    for (const [agentId, dirs] of Object.entries(AGENT_SKILL_DIRS)) {
        // Names only: the device catalog is stored and relayed in the clear.
        const merged = scanAgent(agentId, dirs, homeDir).map(({ name }) => ({ name }));
        if (merged.length > 0) catalog[agentId] = merged;
    }

    // Enforce the serialized budget by dropping whole skills from the tail. The
    // catalog is ~2KB in practice, so this loop is a backstop, not a hot path —
    // it re-measures the real payload each pass rather than keeping a running
    // subtraction that no realistic input would ever exercise.
    let dropped = 0;
    while (payloadBytes(catalog) > PAYLOAD_LIMIT_BYTES) {
        const lastAgent = Object.keys(catalog).pop();
        if (!lastAgent) break;
        catalog[lastAgent].pop();
        dropped += 1;
        if (catalog[lastAgent].length === 0) delete catalog[lastAgent];
    }
    return { catalog, dropped };
};
