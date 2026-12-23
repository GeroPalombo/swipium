// The README's first screen and the links between the docs: the Quickstart comes early, its prompt
// is the one `init --apply` prints, and every relative link and #anchor in the shipped Markdown resolves.

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { smokePrompt } from '../src/cli/initEnding.js';
import { wdaInstallCommand } from '../src/lib/wda.js';

const root = resolve(import.meta.dirname, '..');
const read = (f: string) => readFileSync(join(root, f), 'utf8');
const readme = read('README.md');

const DOCS = [
  ...['README.md', 'CHANGELOG.md', 'CONTRIBUTING.md', 'SECURITY.md', 'SUPPORT.md', 'THREAT_MODEL.md', 'plugin/README.md'],
  'android-agent/README.md',
  ...readdirSync(join(root, 'docs'))
    .filter((f) => f.endsWith('.md'))
    .map((f) => `docs/${f}`),
];

const withoutFences = (md: string) => md.replace(/^[ \t]*(```|~~~)[\s\S]*?^[ \t]*\1[ \t]*$/gm, '');

/** GitHub heading anchors, with -1, -2... for repeated headings, plus explicit <a id>. */
function anchors(md: string): Set<string> {
  const seen = new Map<string, number>();
  const out = new Set([...md.matchAll(/<a id="([^"]+)">/g)].map((m) => m[1]));
  for (const m of withoutFences(md).matchAll(/^#{1,6} +(.+?) *#*$/gm)) {
    const slug = m[1]
      .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
      .toLowerCase()
      .replace(/[^\p{L}\p{N}\p{M}\s_-]/gu, '')
      .replace(/\s/g, '-');
    const n = seen.get(slug) ?? 0;
    seen.set(slug, n + 1);
    out.add(n ? `${slug}-${n}` : slug);
  }
  return out;
}

describe('README first screen', () => {
  it('reaches Why Swipium and the Quickstart within 200 words (badges and HTML not counted)', () => {
    const at = readme.indexOf('\n## Quickstart');
    expect(at).toBeGreaterThan(readme.indexOf('\n## Why Swipium'));
    const prose = readme
      .slice(0, at)
      .replace(/^\[!\[.*$/gm, '')
      .replace(/<[^>]+>/g, '');
    expect(prose.split(/\s+/).filter((w) => /[\p{L}\p{N}]/u.test(w)).length).toBeLessThan(200);
  });

  it('shows the same prompt init --apply prints, and the WebDriverAgent install command', () => {
    expect(readme).toContain(smokePrompt());
    for (const f of ['README.md', 'docs/requirements.md', 'docs/troubleshooting.md']) expect(read(f), f).toContain(wdaInstallCommand());
  });
});

describe('Markdown links', () => {
  it.each(DOCS)('%s: every relative link and anchor resolves', (file) => {
    const broken: string[] = [];
    const text = withoutFences(read(file)).replace(/`[^`\n]*`/g, '');
    const targets = [...text.matchAll(/\]\(([^)\s]+)\)/g), ...text.matchAll(/<img[^>]+src="([^"]+)"/g)].map((m) => m[1]);
    for (const target of targets) {
      if (/^[a-z]+:/i.test(target)) continue;
      const [path, anchor] = target.split('#');
      const abs = path ? resolve(root, dirname(file), path) : join(root, file);
      if (!existsSync(abs)) broken.push(target);
      else if (anchor && abs.endsWith('.md') && !anchors(readFileSync(abs, 'utf8')).has(anchor)) broken.push(target);
    }
    expect(broken).toEqual([]);
  });
});
