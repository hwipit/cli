/**
 * The session menu and the @-file search, asked from the phone, sealed both ways.
 *
 * Both ride the file view's tree frame (`agent.diff.tree.request` → `.result`), whose answer the relay
 * already forwards, and are told apart only by `kind` inside the seal: `commands.request` and
 * `files.search.request`. These tests pin that the answers are sealed and bound to their request,
 * that nothing of the menu or the repository is in the clear, and that the kinds do not cross.
 */

import { execFileSync } from 'child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { v2Party } from '../tests/helpers/seal.js';

process.env.GIT_CONFIG_GLOBAL = '/dev/null';
process.env.GIT_CONFIG_NOSYSTEM = '1';
const TMP = mkdtempSync(join(tmpdir(), 'hwip-agent-menu-'));
process.env.HOME = TMP;
process.env.XDG_STATE_HOME = join(TMP, 'state');
delete process.env.HWIP_FILE_VIEW;

const { handleFileTreeRequest, handleFileBlobRequest, computeListenerDeviceId, setSubscriberTrust } = await import('./listener.js');
const { setFileView } = await import('./file-view-switch.js');
const { getDevicePublicKey, initDeviceCrypto } = await import('./crypto.js');
const { trustEveryKey } = await import('../tests/helpers/trust.js');
const { rememberSessions } = await import('./session-registry.js');

const git = (cwd: string, ...args: string[]): string =>
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd, encoding: 'utf-8' });
const write = (root: string, rel: string, data: string): void => {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), data);
};

const SESSION = 'hwip-api';
const REPO = join(TMP, 'work', 'api');
const SEALED_MAX_BYTES = 24 * 1024;
const phone = v2Party();
let listenerKey: string;

type Wire = Record<string, unknown>;
const ALLOWED_FRAME_KEYS = new Set(['subtype', 'requestId', 'sessionName', 'targetDeviceId', 'at', 'encrypted', 'error']);

beforeAll(async () => {
    await initDeviceCrypto();
    listenerKey = getDevicePublicKey() as string;
    setSubscriberTrust(trustEveryKey);
});
afterAll(() => rmSync(TMP, { recursive: true, force: true }));

const device = () => computeListenerDeviceId();
let sent: Wire[];
const send = (data: Wire) => { sent.push(data); };

/** A tree frame carrying `body` sealed — routing in the clear, the question sealed. */
const frame = (body: Record<string, unknown>, subtype = 'agent.diff.tree.request', requestId = 'r1'): Wire => ({
    subtype,
    targetDeviceId: device(),
    sessionName: SESSION,
    requestId,
    deviceId: 'dev_phone',
    subscriberPublicKey: phone.publicKey,
    encrypted: phone.seal('session.diff', JSON.stringify(body), listenerKey, SESSION),
});

const ask = async (request: Wire, handler = handleFileTreeRequest): Promise<Wire> => {
    const before = sent.length;
    handler(request, send);
    await vi.waitFor(() => expect(sent.length).toBeGreaterThan(before), { timeout: 5000 });
    return sent[sent.length - 1];
};

const opened = (reply: Wire): Record<string, any> =>
    JSON.parse(phone.open('session.diff', reply.encrypted as Parameters<typeof phone.open>[1], SESSION)) as Record<string, any>;

const sealedBytes = (reply: Wire): number => Buffer.byteLength(phone.open('session.diff', reply.encrypted as Parameters<typeof phone.open>[1], SESSION), 'utf-8');

const remember = (agentKind = 'claude', cwd = REPO) => rememberSessions([{ name: SESSION, cwd, agentKind }]);

const skill = (dir: string, name: string, description: string) =>
    write(dir, join(name, 'SKILL.md'), `---\nname: ${name}\ndescription: ${description}\n---\n`);

beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    sent = [];
    setSubscriberTrust(trustEveryKey);
    setFileView(REPO, undefined);
    rmSync(join(TMP, 'state'), { recursive: true, force: true });
    rmSync(join(TMP, '.claude'), { recursive: true, force: true });
    rmSync(join(TMP, '.agents'), { recursive: true, force: true });
    rmSync(REPO, { recursive: true, force: true });
    mkdirSync(REPO, { recursive: true });
    git(REPO, 'init', '-q', '-b', 'main');
    write(REPO, '.gitignore', 'ignored.txt\n');
    write(REPO, 'src/index.ts', 'export const a = 1;\n');
    write(REPO, 'src/components/Button.tsx', 'export {};\n');
    write(REPO, 'README.md', 'hello\n');
    git(REPO, 'add', '-A');
    git(REPO, 'commit', '-q', '-m', 'chore: seed');
    write(REPO, 'src/new.ts', 'one\n');
    write(REPO, 'ignored.txt', 'nobody\n');
});

describe('commands.request', () => {
    const commands = (extra: Record<string, unknown> = {}, requestId = 'r1') =>
        frame({ v: 1, kind: 'commands.request', requestId, ...extra }, 'agent.diff.tree.request', requestId);

    it("answers the session agent's menu sealed, with descriptions, on the tree result frame", async () => {
        remember('claude');
        skill(join(TMP, '.claude', 'skills'), 'secret-skill', 'Private description');
        const reply = await ask(commands());
        expect(reply.error).toBeUndefined();
        expect(reply.subtype).toBe('agent.diff.tree.result');
        expect(Object.keys(reply).every((k) => ALLOWED_FRAME_KEYS.has(k))).toBe(true);
        const plain = JSON.stringify({ ...reply, encrypted: undefined });
        expect(plain).not.toContain('secret-skill');
        expect(plain).not.toContain('Private description');
        const answer = opened(reply);
        expect(answer).toMatchObject({ v: 1, kind: 'commands.result', requestId: 'r1', agentKind: 'claude' });
        expect(answer.entries).toContainEqual({ name: 'secret-skill', description: 'Private description', source: 'user' });
        expect(answer.entries.find((e: { name: string }) => e.name === 'clear')?.source).toBe('builtin');
    });

    it("lists the folder's own skills for that session only", async () => {
        remember('claude');
        skill(join(REPO, '.claude', 'skills'), 'deploy', 'Deploys api');
        const answer = opened(await ask(commands()));
        expect(answer.entries).toContainEqual({ name: 'deploy', description: 'Deploys api', source: 'project' });
    });

    it('answers a codex session with its sigils', async () => {
        remember('codex');
        skill(join(TMP, '.agents', 'skills'), 'ship', 'Ships it');
        const answer = opened(await ask(commands()));
        expect(answer.agentKind).toBe('codex');
        expect(answer.entries).toContainEqual({ name: '$ship', description: 'Ships it', source: 'user' });
    });

    it('pages a menu too large for one sealed answer, every entry once', async () => {
        remember('claude');
        for (let i = 0; i < 400; i += 1) skill(join(TMP, '.claude', 'skills'), `skill-${String(i).padStart(3, '0')}`, 'd'.repeat(90));
        const names: string[] = [];
        let cursor: string | undefined;
        let pages = 0;
        do {
            const reply = await ask(commands(cursor === undefined ? {} : { cursor }, `r${pages}`));
            expect(sealedBytes(reply)).toBeLessThanOrEqual(SEALED_MAX_BYTES);
            const answer = opened(reply);
            names.push(...answer.entries.map((e: { name: string }) => e.name));
            cursor = answer.next;
            pages += 1;
        } while (cursor !== undefined && pages < 20);
        expect(pages).toBeGreaterThan(1);
        expect(new Set(names).size).toBe(names.length);
        for (let i = 0; i < 400; i += 1) expect(names).toContain(`skill-${String(i).padStart(3, '0')}`);
    });

    it('refuses a cursor that is not a page start, and a session it does not know', async () => {
        remember('claude');
        expect((await ask(commands({ cursor: 'abc' }))).error).toBe('bad_request');
        expect((await ask(commands({ cursor: -1 }, 'r2'))).error).toBe('bad_request');
        const nobody = 'hwip-nobody';
        const unknown = {
            ...commands({}, 'r3'),
            sessionName: nobody,
            encrypted: phone.seal('session.diff', JSON.stringify({ v: 1, kind: 'commands.request', requestId: 'r3' }), listenerKey, nobody),
        };
        expect((await ask(unknown)).error).toBe('unknown_session');
    });

    it('does not cross kinds: a commands question on the blob frame is refused, a tree question still lists', async () => {
        remember('claude');
        const onBlob = frame({ v: 1, kind: 'commands.request', requestId: 'r1' }, 'agent.diff.blob.request');
        expect((await ask(onBlob, handleFileBlobRequest)).error).toBe('bad_request');
        const tree = opened(await ask(frame({ v: 1, kind: 'tree.request', requestId: 'r2', path: '' }, 'agent.diff.tree.request', 'r2')));
        expect(tree.kind).toBe('tree.result');
    });
});
