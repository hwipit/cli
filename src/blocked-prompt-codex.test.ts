import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { DEFAULT_MANIFEST } from './agent-rules.default.js';
import { clearRegexCache, evaluateState } from './agent-state.js';
import { parseBlockedDialog } from './blocked-prompt.js';
import { promptStillShown } from './blocked-prompt-seal.js';

const pane = (name: string): string => readFileSync(new URL(`./fixtures/panes/${name}`, import.meta.url), 'utf-8');

const EXEC = pane('codex-blocked-tool-exec.txt');
const EDIT = pane('codex-blocked-tool-edit.txt');
const WRAPPED = pane('codex-blocked-tool-exec-wrapped.txt');

/** The same dialog with the `›` highlight moved from answer 1 to answer 2. */
const onSecond = (text: string): string => text.replace('› 1. Yes', '  1. Yes').replace(/^ {2}2\. /m, '› 2. ');

describe('parseBlockedDialog — codex tool approval (captured, codex-cli 0.166.0)', () => {
    it('reads a shell command: the command, the reason and the answers', () => {
        expect(parseBlockedDialog(EXEC, 'codex')).toMatchObject({
            title: 'Run command',
            detail: ['$ echo ok > probe.txt'],
            note: 'Allow creating probe.txt in the workspace with the requested shell command?',
            question: 'Would you like to run the following command?',
            options: [
                { n: 1, label: 'Yes, proceed (y)', keys: ['enter'] },
                {
                    n: 2,
                    label: "Yes, and don't ask again for commands that start with `echo ok > probe.txt` (p)",
                    keys: ['down', 'enter'],
                    persistent: true,
                },
                { n: 3, label: 'No, and tell Codex what to do differently (esc)', keys: ['down', 'down', 'enter'] },
            ],
        });
    });

    it('joins an answer that wraps onto an indented line, and takes the command from the dialog, not the history', () => {
        const prompt = parseBlockedDialog(WRAPPED, 'codex')!;
        expect(prompt.detail).toEqual(["$ curl -s -o /dev/null -w '%{http_code}' https://example.com"]);
        expect(prompt.options[1]).toMatchObject({
            label: "Yes, and don't ask again for commands that start with `curl -s -o /dev/null -w '%{http_code}' https://example.com` (p)",
            persistent: true,
        });
        expect(prompt.options).toHaveLength(3);
    });

    it('reads a file edit: description and destination, and "these files" as a lasting answer', () => {
        expect(parseBlockedDialog(EDIT, 'codex')).toMatchObject({
            title: 'Edit files',
            detail: ['Description: Apply proposed file edits', 'Destination: /private/tmp/f27cap/README.md'],
            question: 'Would you like to make the following edits?',
            options: [
                { n: 1, keys: ['enter'] },
                { n: 2, label: "Yes, and don't ask again for these files (a)", persistent: true },
                { n: 3, keys: ['down', 'down', 'enter'] },
            ],
        });
    });

    it('reads the coloured capture the way the plain one reads', () => {
        const ansi = pane('codex-blocked-tool-exec.ansi.txt');
        expect(parseBlockedDialog(ansi, 'codex')).toEqual(parseBlockedDialog(EXEC, 'codex'));
    });

    it('counts keys from the highlight the screen shows, and a moved highlight is another prompt', () => {
        const prompt = parseBlockedDialog(EXEC, 'codex')!;
        const moved = parseBlockedDialog(onSecond(EXEC), 'codex')!;
        expect(moved.options.map((o) => o.keys)).toEqual([['up', 'enter'], ['enter'], ['down', 'enter']]);
        expect(moved.id).not.toBe(prompt.id);
        expect(promptStillShown(prompt.id, EXEC)).toBe(true);
        expect(promptStillShown(prompt.id, onSecond(EXEC))).toBe(false);
    });

    it('reads nothing without the confirm footer, a highlight, or numbers 1..n', () => {
        expect(parseBlockedDialog(EXEC.replace('Press enter to confirm or esc to cancel', ''), 'codex')).toBeUndefined();
        expect(parseBlockedDialog(EXEC.replace('› 1. Yes', '  1. Yes'), 'codex')).toBeUndefined();
        expect(parseBlockedDialog(EXEC.replace('  2. Yes', '  4. Yes'), 'codex')).toBeUndefined();
    });

    it('reads nothing when the question is another one (a numbered list in the agent\'s own text)', () => {
        expect(parseBlockedDialog(EXEC.replace('Would you like to run the following command?', 'Pick one?'), 'codex')).toBeUndefined();
    });

    it('reads nothing from the other Codex dialogs or a screen with no dialog', () => {
        for (const name of ['codex-blocked-hooks-review', 'codex-blocked-trust-dialog', 'codex-blocked-update', 'codex-blocked-usage-limit', 'codex-idle', 'codex-working']) {
            expect(parseBlockedDialog(pane(`${name}.txt`), 'codex'), name).toBeUndefined();
        }
    });

    it('reads nothing once the dialog has scrolled off: the history above it is not a prompt', () => {
        expect(parseBlockedDialog(WRAPPED.split('Would you like')[0]!, 'codex')).toBeUndefined();
    });
});

describe('codex rules — tool approval reads blocked', () => {
    const classify = (text: string) => {
        clearRegexCache();
        return evaluateState(text, 'codex', DEFAULT_MANIFEST);
    };

    it.each([['exec', EXEC], ['edit', EDIT], ['wrapped', WRAPPED]])('%s approval is blocked, not idle', (_, text) => {
        expect(classify(text)).toMatchObject({ state: 'blocked', ruleId: 'codex-blocked-tool-approval' });
    });

    it('is not idle even without the blocked rule: the idle guards refuse the screen on their own', () => {
        const without = {
            ...DEFAULT_MANIFEST,
            agents: { codex: DEFAULT_MANIFEST.agents.codex!.filter((r) => r.id !== 'codex-blocked-tool-approval') },
        };
        clearRegexCache();
        for (const text of [EXEC, EDIT, WRAPPED]) expect(evaluateState(text, 'codex', without).state).not.toBe('idle');
    });

    it.each([['idle', 'codex-idle.txt', 'idle'], ['working', 'codex-working.txt', 'working'], ['failed turn', 'codex-idle-after-failed-turn.txt', 'idle']])(
        'leaves the %s screen as it was',
        (_, name, state) => {
            expect(classify(pane(name)).state).toBe(state);
        },
    );

    it('does not fire on a transcript that only quotes the question', () => {
        const quoted = `${pane('codex-idle.txt')}\n  Would you like to run the following command?\n`;
        expect(classify(quoted).ruleId).not.toBe('codex-blocked-tool-approval');
    });
});

describe('Codex queued follow-up questions', () => {
    const queue = '• Queued follow-up inputs\n  ? 1 question\n    ⇧← to answer';
    const composer = '› Ask Codex to do anything';
    const classify = (text: string) => evaluateState(text, 'codex', DEFAULT_MANIFEST);

    it('offers only an open action while the answers are hidden', () => {
        const screen = `${queue}\n\n${composer}`;
        expect(classify(screen)).toMatchObject({ state: 'blocked', ruleId: 'codex-blocked-queued-question' });
        const open = parseBlockedDialog(screen, 'codex');
        expect(open?.options.map(o => o.keys)).toEqual([['shift-left']]);
        expect(parseBlockedDialog(screen.replace('1 question', '1 question · 15s'), 'codex')?.id).toBe(open?.id);
    });

    it('outranks working and idle while multiple questions await answers', () => {
        const screen = `• Working (2s • esc to interrupt)\n${queue.replace('1 question', '12 questions')}\n${composer}\n  ? for shortcuts`;
        expect(classify(screen).state).toBe('blocked');
    });

    it('keeps a question blocked as the countdown appears and expires during work', () => {
        for (const suffix of ['', ' · 20s', ' · 15s', ' · 1s', '']) {
            const pending = queue.replace('1 question', '1 question' + suffix);
            const screen = `• Working (2s • esc to interrupt)\n${pending}\n${composer}\n  ← for agents`;
            expect(classify(screen).ruleId).toBe('codex-blocked-queued-question');
        }
    });

    it('ignores queued messages, missing hints and a past question above a new turn', () => {
        for (const past of [queue.replace('? 1 question', '1 message'), queue.split('⇧')[0], `${queue}\n${composer}\n• Answered.`]) {
            expect(classify(`${past}\n${composer}\n  ? for shortcuts`).state).toBe('idle');
        }
    });
});

describe('Codex expanded questions', () => {
    const panel = [
        '• Queued follow-up inputs', '', '  어느 쪽을 선택할까요?', '',
        '  › 1. 첫 번째', '    2. 두 번째', '       답변', '    3. Other', '',
        '  enter submit   ⌃] skip   ⇧→ main prompt',
    ].join('\n');
    const read = (screen: string) => parseBlockedDialog(screen, 'codex');

    it('binds only the visible named answers to the question and highlight', () => {
        expect(evaluateState(panel, 'codex', DEFAULT_MANIFEST).state).toBe('blocked');
        const prompt = read(panel);
        expect(prompt?.question).toBe('어느 쪽을 선택할까요?');
        expect(prompt?.options.map(o => [o.label, o.keys])).toEqual([
            ['첫 번째', ['enter']], ['두 번째 답변', ['down', 'enter']],
        ]);
        const moved = read(panel.replace('› 1.', '  1.').replace('  2.', '› 2.'));
        expect(moved?.options[0]?.keys).toEqual(['up', 'enter']);
        expect(moved?.id).not.toBe(prompt?.id);
        expect(promptStillShown(prompt!.id, panel)).toBe(true);
        expect(promptStillShown(prompt!.id, panel.replace('두 번째', '세 번째'))).toBe(false);
        expect(promptStillShown(prompt!.id, panel + '\n› Ask Codex to do anything')).toBe(false);
        expect(read(panel.replace('어느', '다른'))?.id).not.toBe(prompt?.id);
    });

    it('refuses stale, clipped, ambiguous and free-text panels', () => {
        for (const invalid of [panel + '\n› New prompt', panel.replace('3. Other', '4. Other'),
            panel.replace('› 1.', '  1.'), panel.replace('3. Other', '3. Incomplete'),
            panel.replace('  2.', '› 2.'), panel.replace('› 1.', '  1.').replace('  3.', '› 3.')]) {
            expect(read(invalid)).toBeUndefined();
        }
    });
});
