import { describe, expect, it } from 'vitest';
import { mergeRows, moreCount, parseMenuRows, referencePath, type MenuReferenceEntry } from './menu-reference.js';

const CLAUDE = [
    '❯ /',
    '──────────',
    '  ❯ /simplify                                              변경 코드 정리 (user)',
    '    /add-dir                                               Add a working directory',
    '    /radio',
    '    /copy                                                  Copy the last response to clipboard (/copy 2 for the one before)',
    '    ↓ 298 more',
].join('\n');

const CODEX_SLASH = [
    '› /status        show current session configuration and token usage',
    '  /model         choose what model and reasoning effort to use',
    '› /',
].join('\n');

const CODEX_DOLLAR = [
    '› 01-plan                       [Skill] Implementation plan — split a multi-file change',
    '  2026 (claude-mem)             [Skill] Open my personal Claude-Mem 2026 Year in Review.',
    '  Automations                   [App] Use Automations to create tasks.',
    '  enter insert · esc close',
    '› $',
].join('\n');

describe('parseMenuRows', () => {
    it('reads claude slash rows, the selected one too, and not the input line or the more marker', () => {
        expect(parseMenuRows(CLAUDE, '/')).toEqual([
            { label: '/simplify', description: '변경 코드 정리 (user)' },
            { label: '/add-dir', description: 'Add a working directory' },
            { label: '/radio', description: '' },
            { label: '/copy', description: 'Copy the last response to clipboard (/copy 2 for the one before)' },
        ]);
    });

    it('reads codex slash rows', () => {
        expect(parseMenuRows(CODEX_SLASH, '/').map((r) => r.label)).toEqual(['/status', '/model']);
    });

    it('reads codex dollar rows with their tag, labels with spaces included', () => {
        expect(parseMenuRows(CODEX_DOLLAR, '$')).toEqual([
            { label: '01-plan', tag: 'Skill', description: 'Implementation plan — split a multi-file change' },
            { label: '2026 (claude-mem)', tag: 'Skill', description: 'Open my personal Claude-Mem 2026 Year in Review.' },
            { label: 'Automations', tag: 'App', description: 'Use Automations to create tasks.' },
        ]);
    });
});

describe('mergeRows', () => {
    it('counts only new labels, so paging stops once the menu is exhausted', () => {
        const seen = new Map<string, MenuReferenceEntry>();
        const rows = parseMenuRows(CLAUDE, '/');
        expect(mergeRows(seen, rows)).toBe(4);
        expect(mergeRows(seen, rows)).toBe(0);
        expect(seen.size).toBe(4);
    });
});

describe('moreCount', () => {
    it('reads the rows a menu says are past the screen', () => {
        expect(moreCount(CLAUDE)).toBe(298);
        expect(moreCount(CODEX_DOLLAR)).toBeUndefined();
    });
});

describe('referencePath', () => {
    it('differs by version, folder and sigil', () => {
        const base = referencePath('claude', '2.1.332', '/a', '/', '/c');
        expect(referencePath('claude', '2.1.333', '/a', '/', '/c')).not.toBe(base);
        expect(referencePath('claude', '2.1.332', '/b', '/', '/c')).not.toBe(base);
        expect(referencePath('claude', '2.1.332', '/a', '$', '/c')).not.toBe(base);
        expect(referencePath('claude', '2.1.332', '/a', '/', '/c')).toBe(base);
    });
});
