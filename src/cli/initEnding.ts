// The end of `swipium init --apply`: what works on this machine, what to do next in this client, and
// one prompt to paste. Kept apart from init.ts so the wording can be tested without registering anything.

import { existsSync, realpathSync } from 'node:fs';
import { basename, delimiter, join, resolve } from 'node:path';
import { androidUsable, iosUsable, platformLines, type PlatformStatus } from './platformStatus.js';
import type { VerifyResult } from './verify.js';

export interface LaunchContext {
  /** The running dist/index.js. */
  self: string;
  /** process.argv[1]: the bin symlink when there is one. */
  argv1?: string;
  env?: NodeJS.ProcessEnv;
  exists?: (p: string) => boolean;
}

/** How to run this same copy of Swipium again: `npx -y swipium` (npx cache, or npx on a local
 *  install), `swipium` (a global install on PATH), else `node <dist/index.js>` (a source checkout). */
export function cliCommand(ctx: LaunchContext): string {
  const env = ctx.env ?? process.env;
  const exists = ctx.exists ?? existsSync;
  const parts = ctx.self.split(/[\\/]/);
  if (parts.includes('_npx') || env.npm_command === 'exec') return 'npx -y swipium';
  const installed = parts.includes('node_modules') || basename(ctx.argv1 ?? '') === 'swipium';
  if (!installed) return `node ${/\s/.test(ctx.self) ? JSON.stringify(ctx.self) : ctx.self}`;
  const names = process.platform === 'win32' ? ['swipium.cmd', 'swipium'] : ['swipium'];
  const onPath = (env.PATH ?? '').split(delimiter).some((dir) => dir && names.some((n) => exists(join(dir, n))));
  return onPath ? 'swipium' : 'npx -y swipium';
}

/** True when both paths name the same directory (symlinks and `..` resolved when they exist). */
export function sameDir(a: string, b: string): boolean {
  const real = (p: string): string => {
    try {
      return realpathSync.native(p);
    } catch {
      return resolve(p);
    }
  };
  return real(a) === real(b);
}

const PROMPT_REST =
  'call qa_test_this with goal "smoke" and waitForCompletion true, poll qa_job_status while it runs, then summarize the report.';

/** The first prompt to paste (the README Quickstart shows the plain form). It names the platform
 *  when only one works here, and the app when the client has no project of its own. */
export function smokePrompt(platforms?: PlatformStatus, app?: string): string {
  const android = !platforms || androidUsable(platforms);
  const ios = !platforms || iosUsable(platforms);
  const where = android === ios ? '' : android ? ' on Android' : ' on iOS';
  return `Use Swipium to smoke test ${app ?? 'this app'}${where}: ${PROMPT_REST}`;
}

/** The self-check part: one line when the server is fine, then a short status per platform. */
export function setupStatusText(r: VerifyResult): string {
  if (!r.ok) {
    const node = r.warnings.find((w) => w.name === 'node');
    return `\nThe registration is saved, but the server self-check FAILED: ${r.error ?? 'unknown error'}\n${node ? `  ${node.detail}. ${node.fix ?? ''}\n` : ''}`;
  }
  const lines = r.platforms ? platformLines(r.platforms, true).map((l) => `  ${l}`) : [];
  return `\nServer check: OK (Swipium ${r.version} starts and its tools load)\n${lines.length ? `\nThis machine:\n${lines.join('\n')}\n` : ''}`;
}

export interface NextSteps {
  /** What to do in this client so it loads the server. */
  clientStep: string;
  /** cliCommand(): how to run Swipium again. */
  command: string;
  verify?: VerifyResult;
  /** Names the app in the prompt, for clients that don't open a project folder. */
  app?: string;
}

/** The numbered next steps. After a failed self-check there is one: fix it and check again. */
export function nextStepsText(o: NextSteps): string {
  const check = `${o.command} verify`;
  if (o.verify && !o.verify.ok) return `\nNext: fix that, then check again with: ${check}\n`;
  const p = o.verify?.platforms;
  const steps = [
    ...(p && !androidUsable(p) && !iosUsable(p) ? [`Set up Android or iOS (see above), then check with: ${check}`] : []),
    o.clientStep,
    `Paste this into the chat:\n\n     ${smokePrompt(p, o.app)}`,
  ];
  return `\nNext:\n${steps.map((s, i) => `  ${i + 1}. ${s}`).join('\n')}\n\nCheck this setup again any time: ${check}\n`;
}

/** The last thing printed when the client's config keeps testing another app. */
export function pinnedElsewhereText(o: {
  client: string;
  file: string;
  pinned: string;
  wanted: string;
  /** Where in the file, and the line to replace with what. */
  where: string;
  from: string;
  to: string;
  restart: string;
}): string {
  return (
    `\n⚠ WARNING: ${o.client} is still set to test another app. This project is NOT registered.\n` +
    `  Swipium is pinned to: ${o.pinned}\n` +
    `  You ran init for:     ${o.wanted}\n\n` +
    `To switch, open ${o.file} and, under ${o.where}, replace\n` +
    `  ${o.from}\nwith\n  ${o.to}\n${o.restart}\n\n` +
    `To keep that setting, name this app in each prompt instead: projectRoot ${JSON.stringify(o.wanted)}\n`
  );
}
