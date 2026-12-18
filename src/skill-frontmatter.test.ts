import { describe, expect, it } from 'vitest';
import { clip, DESCRIPTION_MAX_CHARS, frontMatterField, yamlNestedField } from './skill-frontmatter.js';

const doc = (front: string, body = '# Title\n\nbody: not front matter\n') => `---\n${front}\n---\n${body}`;

describe('frontMatterField', () => {
    it('reads a plain scalar', () => {
        expect(frontMatterField(doc('name: x\ndescription: Plans a change'), 'description')).toBe('Plans a change');
    });

    it('reads a double-quoted scalar without its quotes, escapes undone', () => {
        expect(frontMatterField(doc('description: "Run it — \\"fast\\" mode: on"'), 'description')).toBe('Run it — "fast" mode: on');
    });

    it("reads a single-quoted scalar, '' as one quote", () => {
        expect(frontMatterField(doc("description: 'It''s here: yes'"), 'description')).toBe("It's here: yes");
    });

    it('reads a quoted scalar that runs onto the next lines', () => {
        expect(frontMatterField(doc('description: "first half\n  second half"\nname: x'), 'description')).toBe('first half second half');
    });

    it('reads a folded block scalar as one line', () => {
        expect(frontMatterField(doc('description: >\n  one\n  two\n\n  three\nname: x'), 'description')).toBe('one two three');
    });

    it('reads a literal block scalar with its lines folded to spaces', () => {
        expect(frontMatterField(doc('description: |-\n  line one\n  line two\nname: x'), 'description')).toBe('line one line two');
    });

    it('reads a plain scalar continued on indented lines', () => {
        expect(frontMatterField(doc('description: starts here\n  and goes on\nname: x'), 'description')).toBe('starts here and goes on');
    });

    it('drops a trailing comment from a plain scalar', () => {
        expect(frontMatterField(doc('description: real text # note'), 'description')).toBe('real text');
    });

    it('is undefined without front matter, without the key, with an empty value or an unclosed quote', () => {
        expect(frontMatterField('# Title\ndescription: not front matter', 'description')).toBeUndefined();
        expect(frontMatterField(doc('name: x'), 'description')).toBeUndefined();
        expect(frontMatterField(doc('description:'), 'description')).toBeUndefined();
        expect(frontMatterField(doc('description: "never closed'), 'description')).toBeUndefined();
        expect(frontMatterField('---\ndescription: x\n', 'description')).toBeUndefined();
    });

    it('does not take a nested key of the same name', () => {
        expect(frontMatterField(doc('meta:\n  description: nested'), 'description')).toBeUndefined();
    });
});

describe('yamlNestedField', () => {
    const yaml = 'interface:\n  display_name: "Analytics Dashboard"\n  short_description: Create spreadsheets # note\npolicy:\n  display_name: other\n';

    it('reads a key under its parent, quoted or plain', () => {
        expect(yamlNestedField(yaml, 'interface', 'display_name')).toBe('Analytics Dashboard');
        expect(yamlNestedField(yaml, 'interface', 'short_description')).toBe('Create spreadsheets');
    });

    it('does not read past the parent block or find a missing key', () => {
        expect(yamlNestedField('interface:\n  icon: x\npolicy:\n  display_name: other\n', 'interface', 'display_name')).toBeUndefined();
        expect(yamlNestedField('display_name: top\n', 'interface', 'display_name')).toBeUndefined();
    });
});

describe('clip', () => {
    it('keeps short text and cuts long text to the limit with an ellipsis', () => {
        expect(clip('short')).toBe('short');
        const long = 'a'.repeat(300);
        expect([...clip(long)]).toHaveLength(DESCRIPTION_MAX_CHARS);
        expect(clip(long).endsWith('…')).toBe(true);
    });

    it('never splits a surrogate pair', () => {
        const emoji = '😀'.repeat(150);
        expect(clip(emoji)).toBe(`${'😀'.repeat(DESCRIPTION_MAX_CHARS - 1)}…`);
    });
});
