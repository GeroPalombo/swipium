// The "Before / After" block of a fix check, for report.html, the Markdown report, report.json and a
// PR description. A saved report is untrusted input, so the block is validated again before it is
// rendered, and every value is escaped.

import { z } from 'zod';
import { codeFence, mdText, stripControls } from '../report/export.js';
import { parseFlow } from '../flows/schema.js';
import { NOT_CAUSE, PROOF_STATES, REPETITIONS, type ProofPhase, type ProofState, type VersionReading } from './state.js';
import { loadProof, proofDecision, type Proof, type ProofPhaseRecord } from './store.js';

const str = z.string();
const PhaseViewSchema = z.object({
  at: str,
  device: str,
  version: str,
  passed: z.number(),
  runs: z.number(),
  required: z.number(),
  failure: str.optional(),
  step: str.optional(),
  foundText: z.array(str).optional(),
  evidenceUris: z.array(str),
});
const FixCheckSchema = z.object({
  proofId: str,
  state: z.enum(PROOF_STATES),
  reason: str,
  flowName: str,
  flowYaml: str,
  finalCheck: str,
  appId: str,
  platform: str,
  reset: str,
  before: PhaseViewSchema.nullable(),
  after: PhaseViewSchema.nullable(),
  /** Every run in order, e.g. "before failed". */
  history: z.array(str),
  warnings: z.array(str),
  issueId: str.optional(),
  note: str,
});
export type FixCheckView = z.infer<typeof FixCheckSchema>;
type PhaseView = z.infer<typeof PhaseViewSchema>;

export const STATE_TITLES: Readonly<Record<ProofState, string>> = {
  reproduced: 'bug reproduced',
  not_reproduced: 'bug not reproduced',
  fixed: 'fixed',
  passes_now: 'passes now, fix not shown',
  not_fixed: 'not fixed',
  different_failure: 'fails in a different way',
  flaky: 'flaky',
  inconclusive: 'inconclusive',
};
export const STATE_TONE: Readonly<Record<ProofState, 'good' | 'warn' | 'bad'>> = {
  reproduced: 'warn',
  not_reproduced: 'warn',
  fixed: 'good',
  passes_now: 'warn',
  not_fixed: 'bad',
  different_failure: 'bad',
  flaky: 'bad',
  inconclusive: 'warn',
};

export const versionText = (v: VersionReading): string =>
  v.known
    ? `${v.label ? `${v.label}, ` : ''}${v.kind === 'metro' ? 'debug bundle' : v.kind === 'apk' ? 'APK' : '.app'} ${v.hash.slice(0, 12)}`
    : `not verified: ${v.reason}`;

function phaseView(phase: ProofPhase, r: ProofPhaseRecord): PhaseView {
  const bad = r.attempts.find((a) => a.outcome === 'fail') ?? r.attempts.find((a) => a.outcome !== 'pass');
  return {
    at: r.at,
    device: r.deviceLabel,
    version: versionText(r.version),
    passed: r.attempts.filter((a) => a.outcome === 'pass').length,
    runs: r.attempts.length,
    required: REPETITIONS[phase],
    ...(bad?.reason ? { failure: bad.reason } : {}),
    ...(bad?.step ? { step: bad.step } : {}),
    ...(bad?.foundText?.length ? { foundText: bad.foundText } : {}),
    evidenceUris: [...new Set(r.attempts.flatMap((a) => a.evidenceUris))],
  };
}

export function fixCheckView(proof: Proof): FixCheckView {
  const d = proofDecision(proof);
  const steps = parseFlow(proof.flowYaml).flow?.steps ?? [];
  const last = steps.filter((s) => s.kind === 'assertVisible' || s.kind === 'waitForVisible').at(-1);
  return {
    proofId: proof.proofId,
    state: d.state,
    reason: d.reason,
    flowName: proof.flowName,
    flowYaml: proof.flowYaml,
    finalCheck: last && 'query' in last ? `${last.kind} "${last.query}"` : '',
    appId: proof.appId,
    platform: proof.platform,
    reset: proof.reset,
    before: proof.before ? phaseView('before', proof.before) : null,
    after: proof.after ? phaseView('after', proof.after) : null,
    history: proof.runs.map((r) => `${r.phase} ${r.verdict}`),
    warnings: proof.warnings,
    ...(proof.issueId ? { issueId: proof.issueId } : {}),
    note: NOT_CAUSE,
  };
}

/** The fix checks a session took part in, read back from the project. */
export function sessionFixChecks(root: string, notes: ReadonlyArray<{ proofId?: string }>): FixCheckView[] {
  const ids = new Set(notes.map((n) => n.proofId).filter((id): id is string => !!id));
  return [...ids].flatMap((id) => {
    const p = loadProof(root, id);
    return 'proof' in p ? [fixCheckView(p.proof)] : [];
  });
}

/** Valid fix checks of a report, whoever wrote it. */
export function fixChecksOf(report: { fixChecks?: unknown }): FixCheckView[] {
  if (!Array.isArray(report.fixChecks)) return [];
  return report.fixChecks.slice(0, 20).flatMap((v) => {
    const r = FixCheckSchema.safeParse(v);
    return r.success ? [r.data] : [];
  });
}

const md = (s: string): string => mdText(s.replace(/\s+/g, ' ').trim());
const runsText = (p: PhaseView): string => `${p.passed} of ${p.runs} passed${p.runs < p.required ? ` (${p.required} needed)` : ''}`;
const failureText = (p: PhaseView): string =>
  p.failure ? `${p.step ? `step ${p.step}: ` : ''}${p.failure}${p.foundText ? `. On screen: ${p.foundText.join(', ')}` : ''}` : '-';

/** Rows shared by every format: label, before, after. */
function rows(v: FixCheckView): Array<[string, string, string]> {
  const cell = (p: PhaseView | null, f: (p: PhaseView) => string) => (p ? f(p) : 'not run');
  const row = (label: string, f: (p: PhaseView) => string): [string, string, string] => [label, cell(v.before, f), cell(v.after, f)];
  return [
    row('App version', (p) => p.version),
    row('Runs', runsText),
    row('Failure', failureText),
    row('Device', (p) => p.device),
    row('When', (p) => p.at),
  ];
}

/** Ready to paste in a pull request. */
export function fixCheckMarkdown(v: FixCheckView, heading = '###'): string {
  const fence = codeFence(v.flowYaml);
  const L = [
    `${heading} Fix check: ${STATE_TITLES[v.state]}`,
    '',
    `Flow **${md(v.flowName)}** on ${md(v.appId)} (${md(v.platform)}): ${md(v.reason)}.`,
    '',
    '| | Before | After |',
    '| --- | --- | --- |',
    ...rows(v).map((r) => `| ${r.map(md).join(' | ')} |`),
    '',
    `App reset before each run: ${md(v.reset)}. Final check: ${md(v.finalCheck)}.`,
  ];
  if (v.history.length > (v.before ? 1 : 0) + (v.after ? 1 : 0)) L.push('', `All runs, in order: ${md(v.history.join(', '))}.`);
  for (const w of v.warnings) L.push('', `Note: ${md(w)}.`);
  L.push(
    '',
    `_${md(v.note)}_`,
    '',
    '<details><summary>Flow</summary>',
    '',
    `${fence}yaml`,
    stripControls(v.flowYaml).trimEnd(),
    fence,
    '',
    '</details>',
  );
  return L.join('\n');
}

/** Section for the HTML report. `image` renders one evidence URI (thumbnail, link or "not available"). */
export async function fixChecksHtml(
  checks: readonly FixCheckView[],
  esc: (v: unknown) => string,
  image: (uri: string, alt: string) => Promise<string>,
): Promise<string> {
  if (!checks.length) return '';
  const out = ['<h2 id="fix-check">Before / After</h2>'];
  for (const v of checks) {
    const tone = STATE_TONE[v.state];
    out.push(
      `<section class="banner ${tone}"><h3>${esc(v.flowName)}: <span class="${tone}-t">${esc(STATE_TITLES[v.state])}</span></h3>`,
      `<p>${esc(v.reason)}.</p><p><strong>${esc(v.note)}</strong></p></section>`,
      '<div class="table-wrap"><table><thead><tr><th></th><th>Before</th><th>After</th></tr></thead><tbody>',
      ...rows(v).map(([l, b, a]) => `<tr><th>${esc(l)}</th><td>${esc(b)}</td><td>${esc(a)}</td></tr>`),
    );
    const shots = async (p: PhaseView | null, name: string) =>
      p?.evidenceUris.length
        ? (await Promise.all(p.evidenceUris.slice(0, 4).map((u) => image(u, `${name} evidence`)))).join('<br>')
        : '<span class="muted">none</span>';
    const before = await shots(v.before, 'before');
    out.push(`<tr><th>Evidence</th><td>${before}</td><td>${await shots(v.after, 'after')}</td></tr></tbody></table></div>`);
    out.push(
      `<p>App reset before each run: <code>${esc(v.reset)}</code>. Final check: <code>${esc(v.finalCheck)}</code>. Fix check <code>${esc(v.proofId)}</code>${v.issueId ? `, issue <code>${esc(v.issueId)}</code>` : ''}.</p>`,
    );
    if (v.history.length) out.push(`<p class="muted">All runs, in order: ${esc(v.history.join(', '))}.</p>`);
    for (const w of v.warnings) out.push(`<p class="warn-t">${esc(w)}</p>`);
    out.push(
      `<details><summary>Flow used in both runs</summary><pre class="log">${esc(v.flowYaml)}</pre></details>`,
      `<details><summary>Text for the pull request</summary><pre class="log">${esc(fixCheckMarkdown(v))}</pre></details>`,
    );
  }
  return out.join('\n');
}
