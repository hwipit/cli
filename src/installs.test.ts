import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { findInstalls } from './installs.js';

let root: string;
beforeEach(() => { root = realpathSync(mkdtempSync(join(tmpdir(), 'hwip-installs-'))); });
afterEach(() => rmSync(root, { recursive: true, force: true }));

/** A package at `pkg` with its `bin/hwip` link, the way a global install lays it out. */
const install = (pkg: string, bin: string, version: string): string => {
    const cli = join(root, pkg, 'dist', 'cli.js');
    mkdirSync(dirname(cli), { recursive: true });
    writeFileSync(cli, '');
    chmodSync(cli, 0o755);
    writeFileSync(join(root, pkg, 'package.json'), JSON.stringify({ name: '@hwip/cli', version }));
    mkdirSync(join(root, bin), { recursive: true });
    symlinkSync(cli, join(root, bin, 'hwip'));
    return cli;
};
const path = (...dirs: string[]) => dirs.map((d) => join(root, d)).join(':');

describe('findInstalls', () => {
    it('finds each distinct install, its kind, prefix and version', () => {
        const running = install('nvm/lib/node_modules/@hwip/cli', 'nvm/bin', '1.2.0');
        install('brew/Cellar/hwip/1.0.0/libexec/lib/node_modules/@hwip/cli', 'brew/bin', '1.0.0');
        install('src/cli', 'checkout/bin', '0.0.1');
        install('cache/_npx/ab12/node_modules/@hwip/cli', 'npx/bin', '1.1.0');
        const found = findInstalls(path('nvm/bin', 'brew/bin', 'checkout/bin', 'npx/bin', 'missing'), join(root, 'nvm/bin/hwip'));
        expect(found.map((i) => [i.kind, i.version, i.current])).toEqual([
            ['npm', '1.2.0', true], ['brew', '1.0.0', false], ['other', '0.0.1', false], ['npx', '1.1.0', false],
        ]);
        expect(found[0]).toMatchObject({ prefix: join(root, 'nvm'), real: running });
    });

    it('counts one install once, however many names lead to it', () => {
        install('p/lib/node_modules/@hwip/cli', 'p/bin', '1.2.0');
        mkdirSync(join(root, 'alias'));
        symlinkSync(join(root, 'p/bin/hwip'), join(root, 'alias/hwip'));
        expect(findInstalls(path('p/bin', 'alias', 'p/bin'), join(root, 'alias/hwip'))).toHaveLength(1);
    });

    it('does not count a shim beside the copy it starts', () => {
        const running = install('pnpm/store/node_modules/@hwip/cli', 'unused', '1.2.0');
        mkdirSync(join(root, 'shims'));
        writeFileSync(join(root, 'shims/hwip'), '#!/bin/sh\n');
        expect(findInstalls(path('shims'), running)).toMatchObject([{ real: running, current: true }]);
    });

    it('lists the running copy even when it is not on PATH', () => {
        const running = install('p/lib/node_modules/@hwip/cli', 'p/bin', '1.2.0');
        expect(findInstalls('', running)).toMatchObject([{ kind: 'npm', current: true }]);
    });
});
