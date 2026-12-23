# Swipium Claude Code plugin

A Claude Code plugin that bundles the Swipium MCP server and the `swipium-qa` agent skill. The
repository root has a plugin marketplace (`.claude-plugin/marketplace.json`), so in Claude Code:

```text
/plugin marketplace add GeroPalombo/swipium
/plugin install swipium@swipium
```

| File | What it does |
| --- | --- |
| `.claude-plugin/plugin.json` | Plugin manifest. |
| `.mcp.json` | Registers the server as `npx -y swipium@<version>`, pinned to the plugin's own version so the server and the skill always match, with `SWIPIUM_MAX_WAIT_MS=110000`, so one `qa_test_this {waitForCompletion:true}` or `qa_job_status` call can wait up to 110 s. |
| `skills/swipium-qa/SKILL.md` | The agent skill: the `qa_test_this` loop, what a report lets the agent claim, checking a fix before and after, batching with `qa_flow_run {flowYaml}`, credentials via env, app-control shortcuts, and the CI CLI. |

The plugin never pre-approves consent: every build, boot and install still asks you. To pre-approve
the actions that run no project code on your own machine, register Swipium with `init` instead of
the plugin: uninstall the plugin first (`/plugin uninstall swipium@swipium`), so you don't end up
with two `swipium` servers, then run `npx -y swipium init claude --trust-local --apply` (local or
user scope only; without `--apply` it only previews).

The skill file is generated from `src/skills/content.ts`. Don't edit it here: change the source and
run `SWIPIUM_UPDATE_SKILL=1 npx vitest run test/guidanceSkill.test.ts`, which rewrites this copy and
`skills/swipium-qa/SKILL.md`.

Without the plugin, `swipium init claude --apply` registers the same server and installs the same
skill. See [docs/mcp-server.md](../docs/mcp-server.md#claude-code).

More: [requirements](../docs/requirements.md), [configuration](../docs/configuration.md),
[checking a fix](../docs/flows.md#fix-check), [troubleshooting](../docs/troubleshooting.md),
[upgrading](../docs/upgrading.md) and [support](../SUPPORT.md).
