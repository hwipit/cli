/**
 * The `description` a skill or command file declares in its YAML front matter — the one field the
 * phone menu shows beside the name. Not a YAML parser: it reads one top-level key, in the shapes
 * skill files actually use (measured over ~/.claude, ~/.agents and plugin skills, 2026-12-18):
 * a plain scalar (continued on more-indented lines), a single- or double-quoted scalar, and a
 * `>` or `|` block scalar. Anything else reads as no description rather than a wrong one.
 */

/** Longest description the menu carries; the agents' own menus show about one line. */
export const DESCRIPTION_MAX_CHARS = 100;

/** The front matter block's lines, or none when the file does not open with `---`. */
const frontMatterLines = (text: string): string[] => {
    const lines = text.replace(/^\u{FEFF}/u, '').split(/\r?\n/);
    if (lines[0]?.trim() !== '---') return [];
    const end = lines.findIndex((line, i) => i > 0 && /^(---|\.\.\.)\s*$/.test(line));
    return end < 0 ? [] : lines.slice(1, end);
};

const indentOf = (line: string): number => line.length - line.trimStart().length;

const ESCAPES: Record<string, string> = { b: '\b', f: '\f', n: '\n', r: '\r', t: '\t' };

const unquoteDouble = (body: string): string => body.replace(/\\(["\\/bfnrt])/g, (_, c: string) => ESCAPES[c] ?? c);

/**
 * A quoted scalar that starts on the key's line and may run onto the next lines. Returns undefined
 * when the closing quote never comes inside the front matter.
 */
const quoted = (first: string, rest: string[]): string | undefined => {
    const quote = first[0];
    let text = first.slice(1);
    for (let i = 0; ; i += 1) {
        const close = quote === "'" ? /(?:^|[^'])(?:'')*'(?!')/.exec(text) : /(?:^|[^\\])(?:\\\\)*"/.exec(text);
        if (close) {
            const body = text.slice(0, close.index + close[0].length - 1);
            return quote === "'" ? body.replace(/''/g, "'") : unquoteDouble(body);
        }
        if (i >= rest.length) return undefined;
        text = `${text} ${rest[i].trim()}`;
    }
};

/** The value of top-level `key`, whitespace folded to single spaces, or undefined. */
export const frontMatterField = (text: string, key: string): string | undefined => {
    const lines = frontMatterLines(text);
    const at = lines.findIndex((line) => line.startsWith(`${key}:`));
    if (at < 0) return undefined;
    const first = lines[at].slice(key.length + 1).trim();
    // The value's own lines: everything indented past the key, blank lines included.
    const rest: string[] = [];
    for (const line of lines.slice(at + 1)) {
        if (line.trim() !== '' && indentOf(line) === 0) break;
        rest.push(line);
    }
    let value: string | undefined;
    if (/^[>|][-+0-9]*\s*(#.*)?$/.test(first)) value = rest.map((line) => line.trim()).join(first[0] === '>' ? ' ' : '\n');
    else if (first.startsWith('"') || first.startsWith("'")) value = quoted(first, rest);
    else value = [first.replace(/\s+#.*$/, ''), ...rest.map((line) => line.trim())].join(' ');
    const folded = value?.replace(/\s+/g, ' ').trim();
    return folded ? folded : undefined;
};

/** One YAML scalar on its key's line: quotes removed, a trailing comment off a plain one. */
const scalar = (raw: string): string | undefined => {
    const text = raw.trim();
    const value = text.startsWith('"') || text.startsWith("'") ? quoted(text, []) : text.replace(/\s+#.*$/, '');
    const folded = value?.replace(/\s+/g, ' ').trim();
    return folded ? folded : undefined;
};

/**
 * The value of `key` one level under top-level `parent` in a YAML file — codex's
 * `agents/openai.yaml` `interface.display_name`. Single-line scalars only.
 */
export const yamlNestedField = (text: string, parent: string, key: string): string | undefined => {
    const lines = text.replace(/^\u{FEFF}/u, '').split(/\r?\n/);
    const at = lines.findIndex((line) => line.startsWith(`${parent}:`) && line.slice(parent.length + 1).replace(/#.*$/, '').trim() === '');
    if (at < 0) return undefined;
    for (const line of lines.slice(at + 1)) {
        if (line.trim() === '') continue;
        if (indentOf(line) === 0) break;
        const trimmed = line.trimStart();
        if (trimmed.startsWith(`${key}:`)) return scalar(trimmed.slice(key.length + 1));
    }
    return undefined;
};

/** `text` cut to `max` characters on a code point boundary, an ellipsis marking the cut. */
export const clip = (text: string, max = DESCRIPTION_MAX_CHARS): string => {
    const chars = [...text];
    return chars.length <= max ? text : `${chars.slice(0, max - 1).join('').trimEnd()}…`;
};
