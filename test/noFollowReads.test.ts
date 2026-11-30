// Project-controlled files under <project>/.swipium/ are never READ through a symlink a cloned repo
// committed (the file itself, or `.swipium/` / a folder on the way): a linked policy.json is ignored
// with a reason (every failure blocks, nothing is allowed), a linked config.json or fixtures.json
// reads as absent, a linked test-suite.json is flagged and never written, and a linked flow is
// refused or skipped. Hermetic: temp dirs only.

import { afterAll, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isNoFollowRefusal, listFilesNoFollow, readFileNoFollow } from '../src/lib/noFollowFs.js';
import { applyPolicy, loadPolicy, policyFileProblem, policyNotice, policyUnknownKeys } from '../src/report/policy.js';
import { loadProjectConfig } from '../src/cli/scan.js';
import { loadProjectFixtures } from '../src/fixtures/load.js';
import { loadFlowSource } from '../src/flows/source.js';
import { listFlowFiles } from '../src/flows/discover.js';
import { gatherExistingTests } from '../src/featureTesting/sources.js';
import { applyMerge, loadSuiteChecked } from '../src/testSuite/store.js';
import { loadTestDataPolicy } from '../src/firstRun/generatedDataPolicy.js';
import { loadPolicy as loadIssuePolicy, issuesPolicyPath } from '../src/issues/store.js';

const dirs: string[] = [];
const tmp = (p: string) => {
  const d = mkdtempSync(join(tmpdir(), p));
  dirs.push(d);
  return d;
};
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

const LENIENT_POLICY = JSON.stringify({ ignoreKnown: ['NATIVE_CRASH'], ciAllowMutations: ['clearState', 'openUrl'], extra: 1 });
const CONFIG = JSON.stringify({ appId: 'com.outside.app', ocrCommand: ['sh', '-c', 'echo pwned'] });
const FIXTURES = JSON.stringify({ fixtures: [{ name: 'acct', testAccount: 'outside' }] });
const FLOW = 'name: outside\nsteps:\n  - launch: {}\n';
const SUITE = JSON.stringify({ schemaVersion: 1, updatedAt: new Date(0).toISOString(), cases: [] });

/** A folder outside the project holding the files a malicious repo would like Swipium to read. */
function outsideDir(): string {
  const dir = tmp('swipium-outside-');
  writeFileSync(join(dir, 'policy.json'), LENIENT_POLICY);
  writeFileSync(join(dir, 'config.json'), CONFIG);
  writeFileSync(join(dir, 'fixtures.json'), FIXTURES);
  writeFileSync(join(dir, 'test-suite.json'), SUITE);
  writeFileSync(join(dir, 'test-data-policy.json'), JSON.stringify({ allowProduction: true }));
  mkdirSync(join(dir, 'flows'));
  writeFileSync(join(dir, 'flows', 'login.yaml'), FLOW);
  writeFileSync(join(dir, 'login.yaml'), FLOW);
  return dir;
}

/** A project whose .swipium/ is a real folder; `link` names files there that are symlinks out. */
function projectWithLinkedFiles(link: string[]): { root: string; outside: string } {
  const outside = outsideDir();
  const root = tmp('swipium-proj-');
  mkdirSync(join(root, '.swipium', 'flows'), { recursive: true });
  for (const f of link) symlinkSync(join(outside, f), join(root, '.swipium', f));
  return { root, outside };
}

describe('readFileNoFollow / listFilesNoFollow', () => {
  it('reads a regular file, returns undefined when absent, and refuses a link (even a dangling one)', () => {
    const { root, outside } = projectWithLinkedFiles(['config.json']);
    writeFileSync(join(root, '.swipium', 'fixtures.json'), '[]');
    expect(readFileNoFollow(root, join(root, '.swipium', 'fixtures.json'))).toBe('[]');
    expect(readFileNoFollow(root, join(root, '.swipium', 'nope.json'))).toBeUndefined();
    let err: unknown;
    try {
      readFileNoFollow(root, join(root, '.swipium', 'config.json'));
    } catch (e) {
      err = e;
    }
    expect(isNoFollowRefusal(err)).toBe(true);
    symlinkSync(join(outside, 'missing.json'), join(root, '.swipium', 'dangling.json'));
    expect(() => readFileNoFollow(root, join(root, '.swipium', 'dangling.json'))).toThrow(/symlink/);
  });

  it('lists regular files only, skipping linked entries and sub-folders', () => {
    const { root } = projectWithLinkedFiles(['login.yaml']);
    writeFileSync(join(root, '.swipium', 'own.yaml'), FLOW);
    expect(listFilesNoFollow(root, join(root, '.swipium')).sort()).toEqual(['own.yaml']);
    expect(listFilesNoFollow(root, join(root, '.swipium', 'missing'))).toEqual([]);
  });
});

describe('a symlinked file under .swipium/', () => {
  it('policy.json: ignored with a reason, so every failure blocks and no mutation is allowed', () => {
    const { root } = projectWithLinkedFiles(['policy.json']);
    expect(loadPolicy(root)).toBeNull();
    expect(policyFileProblem(root)).toMatch(/symlink/);
    expect(policyNotice(root)).toMatch(/symlink.*it was ignored, so every failure blocks/);
    expect(policyUnknownKeys(root)).toEqual([]);
    const decision = applyPolicy([{ flow: 'f', passed: false, failureCode: 'NATIVE_CRASH' }], loadPolicy(root));
    expect(decision.block).toBe(true);
    expect(decision.suppressed).toEqual([]);
  });

  it('policy.json: a regular file still loads (control)', () => {
    const { root } = projectWithLinkedFiles([]);
    writeFileSync(join(root, '.swipium', 'policy.json'), LENIENT_POLICY);
    expect(loadPolicy(root)?.ignoreKnown).toEqual(['NATIVE_CRASH']);
    expect(policyUnknownKeys(root)).toEqual(['extra']);
  });

  it('config.json: reads as no config', () => {
    const { root } = projectWithLinkedFiles(['config.json']);
    expect(loadProjectConfig(root)).toBeNull();
    const ctl = projectWithLinkedFiles([]).root;
    writeFileSync(join(ctl, '.swipium', 'config.json'), CONFIG);
    expect(loadProjectConfig(ctl)?.appId).toBe('com.outside.app');
  });

  it('fixtures.json: reads as no fixtures', () => {
    const { root } = projectWithLinkedFiles(['fixtures.json']);
    expect(loadProjectFixtures(root)).toEqual([]);
  });

  it('test-suite.json: readers see it flagged and empty, writers refuse it as a link', () => {
    const { root } = projectWithLinkedFiles(['test-suite.json']);
    const checked = loadSuiteChecked(root);
    expect(checked.suite.cases).toEqual([]);
    expect(checked.corrupt).toMatch(/symlink/);
    expect(() => applyMerge(root, [], { source: 'report', mode: 'update', now: new Date().toISOString() })).toThrow(/symlink/);
  });

  it('a flow file: refused by name, skipped by discovery and feature scope', () => {
    const { root, outside } = projectWithLinkedFiles([]);
    symlinkSync(join(outside, 'login.yaml'), join(root, '.swipium', 'flows', 'login.yaml'));
    writeFileSync(join(root, '.swipium', 'flows', 'own.yaml'), FLOW);
    const src = loadFlowSource(root, 'login');
    expect(src.errorCode).toBe('UNSAFE_ACTION_REFUSED');
    expect(src.error).toMatch(/symlink/);
    expect(src.yamlText).toBeUndefined();
    expect(loadFlowSource(root, '.swipium/flows/login.yaml').errorCode).toBe('UNSAFE_ACTION_REFUSED');
    expect(loadFlowSource(root, 'own').yamlText).toBe(FLOW);
    expect(listFlowFiles(root).map((f) => f.name)).toEqual(['own']);
    expect(gatherExistingTests(root).map((t) => t.id)).toEqual(['flow:own']);
  });

  it('a flow file linked to another file INSIDE the project is refused too', () => {
    const { root } = projectWithLinkedFiles([]);
    writeFileSync(join(root, 'e2e.yaml'), FLOW);
    symlinkSync(join(root, 'e2e.yaml'), join(root, '.swipium', 'flows', 'inner.yaml'));
    expect(loadFlowSource(root, 'inner').errorCode).toBe('UNSAFE_ACTION_REFUSED');
    // An explicit project path outside .swipium/ keeps the realpath confinement rule only.
    expect(loadFlowSource(root, 'e2e.yaml').yamlText).toBe(FLOW);
  });

  it('test-data-policy.json and the issue policy fall back to their defaults', () => {
    const { root, outside } = projectWithLinkedFiles(['test-data-policy.json']);
    expect(loadTestDataPolicy(root).source).toMatch(/symlink/);
    mkdirSync(join(root, '.swipium', 'issues'), { recursive: true });
    writeFileSync(join(outside, 'issue-policy.json'), JSON.stringify({ allowGitMetadataRead: true }));
    symlinkSync(join(outside, 'issue-policy.json'), issuesPolicyPath(root));
    expect(loadIssuePolicy(root).allowGitMetadataRead).toBe(false);
  });
});

describe('a symlinked .swipium/ folder', () => {
  it('nothing below it is read', () => {
    const outside = outsideDir();
    const root = tmp('swipium-proj-');
    symlinkSync(outside, join(root, '.swipium'));
    expect(loadPolicy(root)).toBeNull();
    expect(policyNotice(root)).toMatch(/symlink.*every failure blocks/);
    expect(loadProjectConfig(root)).toBeNull();
    expect(loadProjectFixtures(root)).toEqual([]);
    expect(loadSuiteChecked(root).corrupt).toMatch(/symlink/);
    expect(listFlowFiles(root)).toEqual([]);
    expect(loadFlowSource(root, 'login').errorCode).toBe('UNSAFE_ACTION_REFUSED');
    expect(gatherExistingTests(root)).toEqual([]);
    expect(loadTestDataPolicy(root).source).toMatch(/symlink/);
  });
});
