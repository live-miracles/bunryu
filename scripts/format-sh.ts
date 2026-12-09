/**
 * Format the shell scripts with shfmt's formatter (mvdan/sh, compiled to WebAssembly by
 * sh-syntax, pinned in package.json so every machine formats alike). Biome formats the rest
 * of the repository but has no shell support.
 *
 *   node scripts/format-sh.ts --check            list unformatted scripts, exit 1 if any
 *   node scripts/format-sh.ts --write [file...]  format in place (lint-staged passes files)
 *
 * Without files it takes every tracked *.sh and the git hooks in .husky/.
 */
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { print } from 'sh-syntax';

// shfmt -i 4 -sr: four-space indent and a space after redirections (`> /dev/null`).
const OPTIONS = { indent: 4, spaceRedirects: true };

const [mode, ...given] = process.argv.slice(2);
if (mode !== '--check' && mode !== '--write') {
    console.error('usage: node scripts/format-sh.ts --check|--write [file...]');
    process.exit(2);
}

const files =
    given.length > 0
        ? given
        : execFileSync('git', ['ls-files', '-z', '*.sh', '.husky/*'], { encoding: 'utf8' })
              .split('\0')
              .filter(Boolean);

let failed = false;
for (const file of files) {
    const source = readFileSync(file, 'utf8');
    let formatted: string;
    try {
        formatted = await print(source, { ...OPTIONS, filepath: file });
    } catch (error) {
        console.error(`${file}: ${error instanceof Error ? error.message : String(error)}`);
        failed = true;
        continue;
    }
    if (formatted === source) continue;
    if (mode === '--write') {
        writeFileSync(file, formatted);
    } else {
        console.error(`${file}: not formatted (npm run format)`);
        failed = true;
    }
}
process.exit(failed ? 1 : 0);
