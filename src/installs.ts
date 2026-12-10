// Every hwip a shell on this computer can start. A computer often has several (Homebrew's node next to an nvm
// one), and updating one leaves the others — and whichever is first on PATH — as they were.

import { readFileSync, realpathSync, statSync } from 'fs';
import { delimiter, dirname, join } from 'path';

export interface Install {
    /** The name found on PATH (or the script this process runs). */
    bin: string;
    real: string;
    /** npm: a global `npm i -g`; brew: a formula in the Cellar; npx: a throwaway cache; other: a checkout, pnpm, yarn. */
    kind: 'npm' | 'brew' | 'npx' | 'other';
    /** npm only: the global prefix it is installed under. */
    prefix?: string;
    version: string | null;
    /** The copy this process runs. */
    current: boolean;
}

const NPM_LAYOUT = '/lib/node_modules/@hwip/cli/';

const kindOf = (real: string): Pick<Install, 'kind' | 'prefix'> => {
    if (real.includes('/Cellar/')) return { kind: 'brew' };
    if (real.includes('/_npx/')) return { kind: 'npx' };
    const at = real.indexOf(NPM_LAYOUT);
    return at > 0 ? { kind: 'npm', prefix: real.slice(0, at) } : { kind: 'other' };
};

/** The version of the @hwip/cli package `real` (its `dist/cli.js`) belongs to, or null. */
const versionOf = (real: string): string | null => {
    try {
        const pkg = JSON.parse(readFileSync(join(dirname(real), '..', 'package.json'), 'utf-8')) as { name?: string; version?: string };
        return pkg.name === '@hwip/cli' ? pkg.version ?? null : null;
    } catch {
        return null;
    }
};

const resolveFile = (file: string): string | null => {
    try {
        const real = realpathSync(file);
        return statSync(real).isFile() ? real : null;
    } catch {
        return null;
    }
};

export const findInstalls = (path: string = process.env.PATH ?? '', running: string = process.argv[1] ?? ''): Install[] => {
    const current = running ? resolveFile(running) : null;
    const found = new Map<string, Install>();
    const add = (bin: string) => {
        const real = resolveFile(bin);
        if (!real || found.has(real)) return;
        found.set(real, { bin, real, ...kindOf(real), version: versionOf(real), current: real === current });
    };
    for (const dir of path.split(delimiter)) if (dir) add(join(dir, 'hwip'));
    if (current && !found.has(current)) {
        // A shim (pnpm, asdf, Volta) is a name on PATH that leads to no package: it starts this copy, which is not
        // on PATH itself. Counting both would call one install two, and send the user to remove the only one.
        for (const [real, i] of found) if (i.kind === 'other' && i.version === null) found.delete(real);
        add(running);
    }
    return [...found.values()];
};
