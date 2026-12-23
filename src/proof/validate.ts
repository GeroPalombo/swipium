// What a flow needs before it can back a fix check: it has to state where it starts, end on
// something the app must show, and carry no literal secret (its YAML is saved in the project).

import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, openSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { foldText } from '../core/target.js';
import { looksLikeInlineSecret } from '../flows/lint.js';
import { withinRootOrNull } from '../flows/paths.js';
import { SECRET_VAR_NAME, type Flow, type FlowStep } from '../flows/schema.js';
import { scrubLogCredentials } from '../lib/redact.js';
import { stableHash } from '../lib/stableHash.js';

/** Steps that neither act on the app nor check it. */
const NEUTRAL = new Set<FlowStep['kind']>([
  'prepareTarget',
  'restartApp',
  'waitForIdle',
  'clearOverlay',
  'note',
  'screenshot',
  'assertVisual',
]);
const CHECKS = new Set<FlowStep['kind']>(['assertVisible', 'assertNotVisible', 'waitForVisible', 'assertImage', 'assertDiff']);

const isPause = (s: FlowStep) => s.kind === 'wait' && s.query === undefined;
const isPositive = (s: FlowStep) => s.kind === 'assertVisible' || s.kind === 'waitForVisible';
const isNeutral = (s: FlowStep) => NEUTRAL.has(s.kind) || isPause(s);
const isAction = (s: FlowStep) => !isNeutral(s) && !CHECKS.has(s.kind) && s.kind !== 'wait';

/** Index (in flow.steps) of the assertion that proves the flow starts where it should. */
export function startingAssertionIndex(flow: Flow): number {
  const i = flow.steps.findIndex((s) => !isNeutral(s));
  return i >= 0 && isPositive(flow.steps[i]) ? i : -1;
}

/** Index (in flow.steps) of the first step that acts on the app. */
export const firstActionIndex = (flow: Flow): number => flow.steps.findIndex(isAction);

/** What the checks after the last action look for: the result the flow is about. */
export function finalQueries(flow: Flow): string[] {
  const last = flow.steps.reduce((l, s, i) => (isAction(s) ? i : l), startingAssertionIndex(flow));
  return flow.steps.slice(last + 1).flatMap((s) => (s.kind === 'assertVisible' || s.kind === 'waitForVisible' ? [s.query] : []));
}

/** Names of the `${VAR}`s a flow uses. */
export function flowVariableNames(flow: Flow): string[] {
  const used = JSON.stringify([flow.setup, flow.steps, flow.teardown]).matchAll(/\$\{([^}]+)\}/g);
  return [...new Set([...used].map((m) => m[1]))].sort();
}

/** Final checks that would hold even if the app did nothing: the text of the first check, or text the
 *  flow types itself (it stays in the field). Undefined when at least one says something. */
export function emptyFinalCheck(flow: Flow, resolve: (s: string) => string): string | undefined {
  const start = flow.steps[startingAssertionIndex(flow)];
  const startQuery = start && 'query' in start && typeof start.query === 'string' ? foldText(resolve(start.query)) : '';
  const typed = flow.steps.flatMap((s) => (s.kind === 'inputText' ? [foldText(resolve(s.value))] : []));
  const reasons = finalQueries(flow).map((raw) => {
    const q = foldText(resolve(raw));
    if (startQuery.includes(q)) return `The final check ${JSON.stringify(raw)} is already true on the first screen`;
    if (typed.some((t) => t.includes(q))) return `The final check ${JSON.stringify(raw)} looks for text that the flow types itself`;
    return undefined;
  });
  if (!reasons.length || reasons.includes(undefined)) return undefined;
  return `${reasons[0]}, so it passes even when the app does nothing. End with something that only shows when the app works, such as a title of the next screen.`;
}

const SECRET_FIELD_RE = /passw|passcode|passphrase|\botp\b|one.?time|\bpin\b|\bcvv\b|card.?number|secret|token|api.?key|security.?code/i;

function literalSecretStep(flow: Flow, known: readonly string[]): string | undefined {
  const lists = [
    ['setup', flow.setup],
    ['steps', flow.steps],
    ['teardown', flow.teardown],
  ] as const;
  for (const [name, list] of lists)
    for (const [i, s] of list.entries()) {
      const where = `${name} ${i + 1} (${s.kind})`;
      if (s.kind === 'inputText') {
        const literal = s.value.replace(/\$\{[^}]+\}/g, '').trim();
        const prev = list[i - 1];
        const field = s.into ?? (prev?.kind === 'tap' ? prev.selector : '');
        if (literal && (s.secret || looksLikeInlineSecret(literal) || SECRET_FIELD_RE.test(field))) return where;
      }
      if (s.kind === 'openUrl') {
        const url = s.url.replace(/\$\{[^}]+\}/g, '\u00abvar\u00bb');
        if (scrubLogCredentials(url) !== url || /\/\/[^/@\s]*:[^/@\s\u00ab]+@/.test(url)) return where;
      }
      const text = Object.values(s)
        .filter((v): v is string => typeof v === 'string')
        .join('\n');
      if (known.some((k) => text.includes(k))) return where;
    }
  return undefined;
}

/** Registered secrets long enough to look for as plain text. */
export function searchableSecrets(secrets: Iterable<string>): string[] {
  return [...secrets].filter((s) => s.length >= 6 || (s.length >= 4 && /\d/.test(s) && /\D/.test(s)));
}

/** Problems that stop a flow from being used in a fix check, each saying what to change. A literal
 *  secret is reported by position and never echoed. */
export function proofFlowProblems(flow: Flow, yaml: string, secrets: Iterable<string> = []): string[] {
  const out: string[] = [];
  const known = searchableSecrets(secrets);
  const all = [...flow.setup, ...flow.steps, ...flow.teardown];

  const start = startingAssertionIndex(flow);
  if (start < 0)
    out.push(
      'The flow must start with a check of the first screen: make `assertVisible` or `waitForVisible` the first step of `steps`, before any tap or typing. If it fails, the app was not in the expected state and the run is inconclusive.',
    );
  const lastAction = flow.steps.reduce((last, s, i) => (isAction(s) ? i : last), -1);
  if (!flow.steps.some((s, i) => isPositive(s) && i > Math.max(start, 0) && i > lastAction))
    out.push(
      'The flow must end with something the app has to show: add `assertVisible` or `waitForVisible` after the last action. `assertNotVisible` alone also passes on an empty screen, and `assertVisual` always passes.',
    );
  if (all.some((s) => s.kind === 'tapOcrText' || s.kind === 'assertOcrText'))
    out.push('OCR steps are not supported in a fix check. Use `assertVisible` / `tap` with visible text or an id.');
  if (all.some((s) => Object.entries(s).some(([k, v]) => (k === 'selector' || k === 'query' || k === 'into') && /^@e\d+/.test(String(v)))))
    out.push('`@e` refs only exist in the current screen. Use text or an id, so the flow means the same on both versions.');

  const secretStep = literalSecretStep(flow, known);
  if (secretStep)
    out.push(
      `${secretStep} holds what looks like a literal secret. The flow is saved with the fix check: use a variable such as \${SWIPIUM_TEST_PASSWORD} and pass it in \`variables\`.`,
    );
  else {
    const comments = yaml
      .split('\n')
      .map((l) => /(?:^|\s)#(.*)$/.exec(l)?.[1] ?? '')
      .join('\n');
    if (known.some((k) => yaml.includes(k)) || scrubLogCredentials(comments) !== comments)
      out.push(
        'The flow text (a comment, its name or another field) holds what looks like a secret. Remove it: the flow is saved with the fix check.',
      );
  }
  return out;
}

export interface FlowAsset {
  path: string;
  sha256: string;
}

const MAX_ASSET_BYTES = 32 * 1024 * 1024;

/** Hash of each image the flow compares against. They are frozen with the flow: a new baseline
 *  between phases would change what "passes" means. Throws a readable error for a missing one. */
export function flowAssets(root: string, flow: Flow): FlowAsset[] {
  const paths = new Set<string>();
  for (const s of [...flow.setup, ...flow.steps, ...flow.teardown]) {
    if (s.kind === 'tapImage' || s.kind === 'assertImage') paths.add(s.template);
    if (s.kind === 'assertDiff') paths.add(join('.swipium', 'baselines', `${s.baseline}.png`));
  }
  return [...paths].sort().map((path) => {
    const abs = withinRootOrNull(root, path);
    if (!abs) throw new Error(`image ${path} is outside the project`);
    let fd: number;
    try {
      fd = openSync(abs, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    } catch {
      throw new Error(`image ${path} cannot be read. Create it before the fix check`);
    }
    try {
      const st = fstatSync(fd);
      if (!st.isFile() || st.size > MAX_ASSET_BYTES) throw new Error(`image ${path} is not a regular file under 32 MB`);
      return { path, sha256: createHash('sha256').update(readFileSync(fd)).digest('hex') };
    } finally {
      closeSync(fd);
    }
  });
}

/** The frozen part: the exact YAML, its images, and how the app is prepared. */
export function frozenHash(v: { flowYaml: string; assets: FlowAsset[]; reset: string; appId: string; platform: string }): string {
  return stableHash({ flowYaml: v.flowYaml, assets: v.assets, reset: v.reset, appId: v.appId, platform: v.platform });
}

/** Salted hash of the values a phase used for each non-secret variable, to warn when they change.
 *  Secret-looking names and registered secret values are left out, not hashed. */
export function variableFingerprints(
  flow: Flow,
  lookup: (name: string) => string | undefined,
  salt: string,
  secrets: ReadonlySet<string>,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of flowVariableNames(flow)) {
    const value = lookup(name);
    if (value === undefined || SECRET_VAR_NAME.test(name) || secrets.has(value)) continue;
    out[name] = createHash('sha256').update(`${salt}\0${name}\0${value}`).digest('hex').slice(0, 16);
  }
  return out;
}
