// Doc-version lockstep: THREAT_MODEL.md ships in the npm tarball and states a Swipium
// version. It once drifted to a version that never existed; this pins it to package.json
// so `release:check` (which runs the test suite) catches any future drift. The CI recipe in
// docs/ci-reports.md pins `swipium@<version>` the same way.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const root = join(import.meta.dirname, '..');
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { version: string };

describe('doc version lockstep', () => {
  it('THREAT_MODEL.md states the same version as package.json', () => {
    const threatModel = readFileSync(join(root, 'THREAT_MODEL.md'), 'utf8');

    const match = threatModel.match(/\(Swipium ([0-9]+\.[0-9]+\.[0-9]+[^)]*)\)/);
    expect(match, 'THREAT_MODEL.md must contain a "(Swipium <version>)" marker').not.toBeNull();
    expect(match![1]).toBe(pkg.version);
  });

  it('the CI recipe in docs/ci-reports.md pins swipium to the package.json version', () => {
    const doc = readFileSync(join(root, 'docs', 'ci-reports.md'), 'utf8');

    const pins = [...doc.matchAll(/\bswipium@([0-9][^\s"'`]*)/g)].map((m) => m[1]);
    expect(pins.length, 'docs/ci-reports.md must install a pinned swipium@<version>').toBeGreaterThan(0);
    for (const v of pins) expect(v).toBe(pkg.version);
    // Every CI step uses the pinned install, never an unpinned `npx swipium` download.
    expect(doc).not.toMatch(/npx (-y )?swipium(?!@)/);
    expect(doc).not.toMatch(/"args": \["-y", "swipium"\]/);
  });
});
