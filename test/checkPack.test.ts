import { describe, expect, it } from 'vitest';
import { duplicatePaths } from '../scripts/check-pack.mjs';

describe('check-pack duplicate guard', () => {
  it('flags "name 2.ext" files and "name 2/" folders', () => {
    expect(duplicatePaths(['dist/server 2.js', 'docs 2/tools.md', 'skills/swipium-qa/SKILL 3.md'])).toEqual([
      'dist/server 2.js',
      'docs 2/tools.md',
      'skills/swipium-qa/SKILL 3.md',
    ]);
  });

  it('passes ordinary package paths', () => {
    expect(
      duplicatePaths([
        'dist/index.js',
        'dist/tools/v2.js',
        'docs/ci-reports.md',
        'android-agent/src/Main.java',
        'CHANGELOG.md',
        'dist/a2.js',
      ]),
    ).toEqual([]);
  });
});
