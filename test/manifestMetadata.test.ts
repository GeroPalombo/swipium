// Package metadata stays worded one way: the npm package, the MCP Registry entry, the Claude
// Code plugin and its marketplace entry all start from the same description, and the plugin's
// keywords are a subset of the npm keywords.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const root = join(import.meta.dirname, '..');
const json = <T>(f: string) => JSON.parse(readFileSync(join(root, f), 'utf8')) as T;

type Meta = { description: string; keywords?: string[] };
const pkg = json<Meta>('package.json');
const server = json<Meta & { packages: Array<{ environmentVariables: Array<{ name: string; isRequired?: boolean }> }> }>('server.json');
const plugin = json<Meta>('plugin/.claude-plugin/plugin.json');
const market = json<{ plugins: Array<Meta & { name: string; category?: string }> }>('.claude-plugin/marketplace.json');
const marketEntry = market.plugins.find((p) => p.name === 'swipium')!;

describe('manifest metadata alignment', () => {
  it('server.json holds the shared description, within the MCP Registry limit', () => {
    expect(server.description.length).toBeGreaterThan(0);
    expect(server.description.length).toBeLessThanOrEqual(100);
  });

  it('package.json, plugin.json and the marketplace entry start with the server.json description', () => {
    for (const d of [pkg.description, plugin.description, marketEntry.description]) expect(d.startsWith(server.description)).toBe(true);
    expect(marketEntry.description).toBe(plugin.description);
  });

  it('the plugin and marketplace share keywords, all of them npm keywords', () => {
    expect(plugin.keywords?.length).toBeGreaterThan(0);
    expect(marketEntry.keywords).toEqual(plugin.keywords);
    for (const k of plugin.keywords!) expect(pkg.keywords).toContain(k);
    expect(marketEntry.category).toBeTruthy();
  });

  it('every server.json environment variable is optional and documented in docs/configuration.md', () => {
    const doc = readFileSync(join(root, 'docs', 'configuration.md'), 'utf8');
    for (const v of server.packages[0].environmentVariables) {
      expect(v.isRequired, v.name).toBe(false);
      const documented = doc.includes(`\`${v.name}\``) || (v.name.startsWith('SWIPIUM_TEST_') && doc.includes('`SWIPIUM_TEST_*`'));
      expect(documented, `${v.name} is not in docs/configuration.md`).toBe(true);
    }
  });
});
