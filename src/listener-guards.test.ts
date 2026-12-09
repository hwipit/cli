import { describe, expect, it, vi } from 'vitest';
import { checkRateLimit, handlePush } from './listener.js';

// t88 (t81 lens notes #2-#4): one admission order for typing into a pane, a bounded rate map,
// and keys that never travel with text.

const ME = 'dev_guards_me';
const claude = () => ({ command: 'claude', shellMarked: false });

const push = (extra: Record<string, unknown>) => ({
    pushId: 'p-guards',
    type: 'agent.command',
    agentSessionName: 'hwip-a',
    targetDeviceId: ME,
    ...extra,
}) as Parameters<typeof handlePush>[0];

const base = (extra: Parameters<typeof handlePush>[1] = {}): Parameters<typeof handlePush>[1] => ({
    deviceId: () => ME,
    paneProbe: claude,
    inject: () => true,
    insertText: () => true,
    sendKeys: () => true,
    rateLimit: () => true,
    paneCwd: () => null,
    paneState: () => null,
    ...extra,
});

describe('an attachment is downloaded only for a push that would be typed', () => {
    const files = [{ fileName: 'a.png', fileKey: 'k1' }];

    it('no such session: nothing is downloaded', async () => {
        const download = vi.fn(async () => ['/tmp/a.png']);
        const ok = await handlePush(push({ body: 'hi', files }), base({ paneProbe: () => null, downloadAttachments: download }));
        expect(ok).toBe(false);
        expect(download).not.toHaveBeenCalled();
    });

    it('rate limit spent: nothing is downloaded', async () => {
        const download = vi.fn(async () => ['/tmp/a.png']);
        const ok = await handlePush(push({ body: 'hi', files }), base({ rateLimit: () => false, downloadAttachments: download }));
        expect(ok).toBe(false);
        expect(download).not.toHaveBeenCalled();
    });

    it('an admitted push spends one rate token, not two', async () => {
        const download = vi.fn(async () => ['/tmp/a.png']);
        const rateLimit = vi.fn(() => true);
        const inject = vi.fn(() => true);
        const ok = await handlePush(push({ body: 'hi', files }), base({ rateLimit, inject, downloadAttachments: download }));
        expect(ok).toBe(true);
        expect(download).toHaveBeenCalledTimes(1);
        expect(inject).toHaveBeenCalledTimes(1);
        expect(rateLimit).toHaveBeenCalledTimes(1);
    });
});

describe('the rate map stays bounded', () => {
    it('a full map admits a new name by evicting the oldest, never by refusing', () => {
        const t0 = 1_000_000_000_000;
        for (let i = 0; i < 5_000; i++) expect(checkRateLimit(`bound-${i}`, t0)).toBe(true);
        expect(checkRateLimit('bound-one-more', t0)).toBe(true);
        // The earliest names were evicted and restart with a full bucket; recent ones keep their spent tokens.
        expect(checkRateLimit('bound-0', t0)).toBe(true);
        expect(checkRateLimit('bound-one-more', t0 + 10 * 60_000)).toBe(true);
    });
});

describe('keys never travel with text', () => {
    it.each([
        ['body', { body: 'hello', keys: ['enter'] }],
        ['insert', { insert: 'abc', keys: ['enter'] }],
        ['files', { keys: ['enter'], files: [{ fileName: 'a.png', fileKey: 'k1' }] }],
    ])('keys beside %s are refused whole', async (_w, extra) => {
        const reasons: string[] = [];
        const sendKeys = vi.fn(() => true);
        const download = vi.fn(async () => []);
        const ok = await handlePush(push(extra), base({ sendKeys, downloadAttachments: download, reportRefusal: (r) => reasons.push(r.reason) }));
        expect(ok).toBe(false);
        expect(sendKeys).not.toHaveBeenCalled();
        expect(download).not.toHaveBeenCalled();
        expect(reasons).toEqual(['invalid_command']);
    });

    it('keys alone still go through', async () => {
        await expect(handlePush(push({ keys: ['enter'] }), base())).resolves.toBe(true);
    });
});

describe('a message is not typed into a dialog', () => {
    // Measured 2026-12-09: a message submitted into Claude Code's Bash permission prompt chose "1. Yes".
    const blocked = () => 'blocked' as const;

    it('a body is refused while the agent waits in a dialog, before a rate token or a download', async () => {
        const reasons: string[] = [];
        const inject = vi.fn(() => true);
        const rateLimit = vi.fn(() => true);
        const download = vi.fn(async () => ['/tmp/a.png']);
        const ok = await handlePush(
            push({ body: 'hello', files: [{ fileName: 'a.png', fileKey: 'k1' }] }),
            base({ paneState: blocked, inject, rateLimit, downloadAttachments: download, reportRefusal: (r) => reasons.push(r.reason) }),
        );
        expect(ok).toBe(false);
        expect(inject).not.toHaveBeenCalled();
        expect(rateLimit).not.toHaveBeenCalled();
        expect(download).not.toHaveBeenCalled();
        expect(reasons).toEqual(['agent_blocked']);
    });

    it.each(['working', 'idle', 'unknown', null] as const)('a body is typed when the screen reads %s', async (state) => {
        const inject = vi.fn(() => true);
        const ok = await handlePush(push({ body: 'hello' }), base({ paneState: () => state, inject }));
        expect(ok).toBe(true);
        expect(inject).toHaveBeenCalledTimes(1);
    });

    it('an insert still goes in: it has no Enter, and it is how the phone answers a y/n prompt', async () => {
        const insertText = vi.fn(() => true);
        const ok = await handlePush(push({ insert: 'y' }), base({ paneState: blocked, insertText }));
        expect(ok).toBe(true);
        expect(insertText).toHaveBeenCalledWith('hwip-a', 'y');
    });

    it('keys still go in: they are how the phone answers or leaves a dialog', async () => {
        const sendKeys = vi.fn(() => true);
        const ok = await handlePush(push({ keys: ['escape'] }), base({ paneState: blocked, sendKeys }));
        expect(ok).toBe(true);
        expect(sendKeys).toHaveBeenCalledTimes(1);
    });
});
