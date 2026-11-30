// Release guard: fails when the npm tarball would ship a sync-conflict copy such as
// `dist/server 2.js` or a `docs 2/` folder. iCloud Drive and Finder create these next to the
// real file, and a stray copy in the package is dead weight at best and a stale module at worst.
// Run by `npm run release:check` after `npm pack --dry-run`. Not shipped in the package.

import { execFileSync } from 'node:child_process';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

/** Paths that look like a "name 2.ext" file or sit under a "name 2/" folder. */
export function duplicatePaths(paths) {
  return paths.filter((p) => / \d+\.[A-Za-z0-9]+$/.test(p) || / \d+\//.test(p));
}

function packedPaths() {
  const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  const out = execFileSync(npm, ['pack', '--dry-run', '--json', '--ignore-scripts'], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'inherit'],
    shell: process.platform === 'win32',
  });
  // npm 10 and 11 print an array of packages; npm 12 prints an object keyed by package name.
  const parsed = JSON.parse(out);
  const packs = Array.isArray(parsed) ? parsed : Object.values(parsed);
  return packs.flatMap((pack) => pack.files.map((f) => f.path));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const paths = packedPaths();
  const bad = duplicatePaths(paths);
  if (bad.length) {
    process.stderr.write(
      `check-pack: the package would include ${bad.length} duplicate file(s), likely iCloud or Finder conflict copies:\n` +
        bad.map((p) => `  ${p}\n`).join('') +
        'Delete them (and keep the checkout out of synced folders), then rerun.\n',
    );
    process.exitCode = 1;
  } else {
    process.stdout.write(`check-pack: ${paths.length} files, no duplicate copies.\n`);
  }
}
