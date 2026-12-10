import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { handlePush, saveFileFromS3, setSubscriberTrust, type SaveFileDeps } from './listener.js';
import type { SubscriberTrust } from './subscriber-trust.js';
import { encryptPushBodyForDevices, getDevicePublicKey, initDeviceCrypto } from './crypto.js';
import { v2Party } from '../tests/helpers/seal.js';

// C156: a type:'file' push is saved only when its sender checks out. On a listener that pins its senders, a push sealed
// for this machine names its sender inside the sealed body (`from`, else the stamped id) and that sender's key is admitted
// like a sealed command's; the attachments are the ones the sealed body lists.

const ME = 'dev_listener_me';
const ATTACKER = 'dev_attacker';
const PHONE_ID = 'dev_phone';

const phone = v2Party();
const stranger = v2Party();
const admit = vi.fn(async (who: { deviceId: string; publicKey: string }) =>
    who.deviceId === PHONE_ID && who.publicKey === phone.publicKey
        ? { kind: 'seal' as const, publicKey: phone.publicKey }
        : { kind: 'refuse' as const, code: 'e2ee_required', reason: 'unknown sender' });
const trust = (sealedOnly: boolean): SubscriberTrust =>
    ({ admit, sealedOnly: () => sealedOnly, acceptCommand: () => false }) as unknown as SubscriberTrust;

let receiverPublicKey = '';
beforeAll(async () => {
    await initDeviceCrypto();
    receiverPublicKey = getDevicePublicKey() ?? '';
});
afterEach(() => { setSubscriberTrust(null); admit.mockClear(); });

const run = async (push: Record<string, unknown>) => {
    const saved: string[] = [];
    const banners: Array<{ title: string; body: string }> = [];
    const ok = await handlePush(
        { pushId: 'p1', type: 'file', senderDeviceId: ATTACKER, ...push } as never,
        {
            deviceId: () => ME,
            saveFile: async (_p, f) => { saved.push(f.fileName); return `/tmp/x/${f.fileName}`; },
            notify: async (n) => { banners.push({ title: n.title, body: n.body }); return true; },
        },
    );
    await new Promise((r) => setTimeout(r, 5));
    return { ok, saved, banners };
};

/** A file push sealed for this machine by `party`, the way the app and the MCP server seal one. */
const sealedFilePush = (party: ReturnType<typeof v2Party>, over: { sealed?: object; stamp?: string; plainTitle?: string; attachedIv?: string } = {}) => {
    const file = party.sealFile(Buffer.from('payload'), receiverPublicKey);
    const body = party.sealPush({ title: 'shot.png', files: [{ iv: file.iv, name: 'shot.png', type: 'image/png', size: 7 }], ...over.sealed }, receiverPublicKey);
    return {
        isEncrypted: true,
        senderDeviceId: over.stamp ?? PHONE_ID,
        senderPublicKey: party.publicKey,
        ...(over.plainTitle ? { title: over.plainTitle } : {}),
        body: body.body,
        deviceKeyMap: { [ME]: body.entry },
        files: [{ fileKey: 'k', fileName: 'file', iv: over.attachedIv ?? file.iv, deviceKeyMap: { [ME]: file.entry } }],
    };
};

describe('type:file push sender check', () => {
    it('plain file from any sender id is still saved when no trust is configured (E2E not on for the account)', async () => {
        const r = await run({ title: 'Mom: please open', files: [{ fileKey: 'k', fileName: 'a.txt' }] });
        expect(r.ok).toBe(true);
        expect(r.saved).toEqual(['a.txt']);
    });

    it('plain file is still saved on a listener that pins senders but does not only seal', async () => {
        setSubscriberTrust(trust(false));
        const r = await run({ files: [{ fileKey: 'k', fileName: 'a.txt' }] });
        expect(r.ok).toBe(true);
        expect(admit).not.toHaveBeenCalled();
    });

    it('gate: sealedOnly refuses a plain file', async () => {
        setSubscriberTrust(trust(true));
        const r = await run({ files: [{ fileKey: 'k', fileName: 'a.txt' }] });
        expect(r.ok).toBe(false);
        expect(r.saved).toEqual([]);
    });

    it('sealedOnly refuses a file sealed by an unregistered key, and asks admit who it is', async () => {
        setSubscriberTrust(trust(true));
        const r = await run(sealedFilePush(stranger, { stamp: ATTACKER }));
        expect(r.ok).toBe(false);
        expect(r.saved).toEqual([]);
        expect(admit).toHaveBeenCalledWith({ deviceId: ATTACKER, publicKey: stranger.publicKey });
    });

    it('sealedOnly refuses a file sealed only at the attachment, with no sealed body naming a sender', async () => {
        setSubscriberTrust(trust(true));
        const file = stranger.sealFile(Buffer.from('payload'), receiverPublicKey);
        const r = await run({ files: [{ fileKey: 'k', fileName: 'evil.txt', iv: file.iv, deviceKeyMap: { [ME]: file.entry } }] });
        expect(r.ok).toBe(false);
        expect(r.saved).toEqual([]);
    });

    it('saves a file sealed by the confirmed phone, and the banner names the sealed title, not the relay\'s', async () => {
        setSubscriberTrust(trust(true));
        const r = await run(sealedFilePush(phone, { plainTitle: 'Mom: please open' }));
        expect(r.ok).toBe(true);
        expect(r.saved).toEqual(['shot.png']);
        expect(r.banners[0].body).toContain('from shot.png');
        expect(r.banners[0].body).not.toContain('Mom');
    });

    it('refuses a file whose sealed `from` is not the device the relay stamped', async () => {
        setSubscriberTrust(trust(false));
        const r = await run(sealedFilePush(phone, { sealed: { from: 'dev_other' } }));
        expect(r.ok).toBe(false);
        expect(r.saved).toEqual([]);
    });

    it('refuses a file sealed by the phone but stamped as another device with no `from`', async () => {
        setSubscriberTrust(trust(false));
        const r = await run(sealedFilePush(phone, { stamp: ATTACKER }));
        expect(r.ok).toBe(false);
    });

    it('refuses an API-key stamp with no `from` in the sealed body', async () => {
        setSubscriberTrust(trust(false));
        const r = await run(sealedFilePush(phone, { stamp: 'api_k1' }));
        expect(r.ok).toBe(false);
        expect(admit).not.toHaveBeenCalled();
    });

    it('accepts an API-key stamp when the sealed body names the confirmed device', async () => {
        setSubscriberTrust(trust(false));
        const r = await run(sealedFilePush(phone, { stamp: 'api_k1', sealed: { from: PHONE_ID } }));
        expect(r.ok).toBe(true);
    });

    it('refuses attachments that are not the ones the sealed body lists', async () => {
        setSubscriberTrust(trust(false));
        const r = await run(sealedFilePush(phone, { attachedIv: 'AAAAAAAAAAAAAAAA' }));
        expect(r.ok).toBe(false);
        expect(r.saved).toEqual([]);
    });

    it('takes a sealed body with no file list from a confirmed sender (an older sender)', async () => {
        setSubscriberTrust(trust(true));
        const push = sealedFilePush(phone);
        const old = phone.sealPush({ title: 'old.png' }, receiverPublicKey);
        const r = await run({ ...push, body: old.body, deviceKeyMap: { [ME]: old.entry } });
        expect(r.ok).toBe(true);
    });

    it('takes a file sealed with this machine\'s own key by the device id the body names (an API-key send on this host)', async () => {
        setSubscriberTrust(trust(true));
        const file = phone.sealFile(Buffer.from('payload'), receiverPublicKey);
        const sealed = await encryptPushBodyForDevices(
            { from: ME, title: 'mine.txt', files: [{ iv: file.iv, name: 'mine.txt', type: 'text/plain', size: 7 }] },
            [{ deviceId: ME, publicKey: receiverPublicKey }],
        );
        const r = await run({
            isEncrypted: true, senderDeviceId: 'api_k1', senderPublicKey: sealed.senderPublicKey, body: sealed.body, deviceKeyMap: sealed.deviceKeyMap,
            files: [{ fileKey: 'k', fileName: 'file', iv: file.iv, deviceKeyMap: { [ME]: file.entry } }],
        });
        expect(r.ok).toBe(true);
        expect(r.saved).toEqual(['mine.txt']);
        expect(admit).not.toHaveBeenCalled();
    });

    it('refuses "this machine" when the push was not sealed with this machine\'s key', async () => {
        setSubscriberTrust(trust(true));
        const r = await run(sealedFilePush(stranger, { stamp: 'api_k1', sealed: { from: ME } }));
        expect(r.ok).toBe(false);
        expect(admit).not.toHaveBeenCalled();
    });
});

describe('name escape and overwrite (real saver)', () => {
    const harness = (bytes: Buffer) => {
        const dir = mkdtempSync(join(tmpdir(), 'hwip-c156-'));
        const fetchFn: typeof fetch = async (input) =>
            String(input).startsWith('https://api.example')
                ? new Response(JSON.stringify({ data: { downloadUrl: 'https://b.s3.ap-northeast-2.amazonaws.com/o?X=1' } }))
                : new Response(bytes);
        const deps: SaveFileDeps = { ctx: { apiKey: 'k', baseUrl: 'https://api.example/v1' }, fetchFn, deviceId: () => ME, downloadsDir: () => dir };
        return { dir, deps };
    };

    it('BY-DESIGN: ../ stays inside Downloads, existing file is never overwritten', async () => {
        const h = harness(Buffer.from('new'));
        writeFileSync(join(h.dir, 'passwd'), 'orig');
        const a = await saveFileFromS3({ pushId: 'p' }, { fileKey: 'k', fileName: '../../../etc/passwd' }, h.deps);
        expect(a).toBe(join(h.dir, 'passwd (2)'));
        expect(readFileSync(join(h.dir, 'passwd'), 'utf8')).toBe('orig');
        expect(readdirSync(h.dir).sort()).toEqual(['passwd', 'passwd (2)']);
        expect(existsSync('/etc/passwd (2)')).toBe(false);
    });
});
