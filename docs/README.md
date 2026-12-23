# Swipium Docs

Public documentation for the Swipium MCP server. Start with the top-level [README](../README.md): what Swipium does, why, the quickstart, starter prompts, and a short version of the pages below.

## Guides

- [Requirements](requirements.md): host, Node.js and MCP protocol versions, what each kind of app needs, how the Android SDK is found, and installing WebDriverAgent for iOS.
- [Concepts](concepts.md): sessions, jobs and cancellation, project root, consent (prompts, the `requiresConsent` re-call, operator pre-approval for headless runs and `init --trust-local`), secrets and redaction, screens, refs and settling (stable and stale refs), iOS modes (visual-only vs WebDriverAgent), devices (auto-binding and the `SWIPIUM_DEVICE` pin), what's in a report and how its evidence works (steps, checkpoints, flags, latest attempt wins, the secure-field guard), and a glossary of terms such as app map, flow, POM suite, and `@eN` refs.
- [Flows](flows.md): writing, running, and repairing replayable flows, [checking a fix](flows.md#fix-check) before and after a change, with an example, automatic waits, batching steps with an inline `flowYaml`, variables, the POM suite layout with `swipium suite` exit codes, and CI policy.
- [MCP Server](mcp-server.md): the server command, per-client setup (Claude Code and its plugin, Codex, Gemini CLI, Cursor, VS Code, Claude Desktop, Windsurf, headless runs), the swipium-qa skill, server settings (`SWIPIUM_MAX_WAIT_MS`, `SWIPIUM_TOOLS`, `SWIPIUM_ANDROID_DUMPER`, emulator boot), protocol versions (2025-06-18, 2025-11-25 and 2026-07-28), what the model sees, server behavior, verification, debugging, and troubleshooting.
- [CI Reports](ci-reports.md): `swipium report` output formats (HTML, JUnit, GitHub summary, Markdown, JSON, experimental SARIF), a GitHub Actions recipe that uploads the HTML report with a headless agent step, pre-approving consents in CI, the gate verdict in each format, and the release-gate policy.

## Reference

- [Tool Reference](tools.md): every public MCP tool, grouped by capability, with parameters, consent behavior, the [failure-code catalog](tools.md#failure-codes), and the [1.5.0 migration table](tools.md#migrating-from-150). This is the authoritative tool list.
- [Configuration](configuration.md): every environment variable, and where results are stored.
- [CLI](cli.md): every `swipium` command with its options and exit codes.
- [Troubleshooting](troubleshooting.md): common failure codes and their fixes.
- [Physical Devices](physical-devices.md): why real devices are refused today (`PHYSICAL_DEVICE_UNSUPPORTED`) and what supporting them would require.

## Elsewhere in the repository

- [Upgrading](upgrading.md): what changed per release, with links to the checklists; from 1.5, also see the [migration table in the CHANGELOG](../CHANGELOG.md#migrating-from-150).
- Security: [Threat Model](../THREAT_MODEL.md) and [Security Policy](../SECURITY.md).
- Release history: [CHANGELOG](../CHANGELOG.md).
- Android dumper: [android-agent/README.md](../android-agent/README.md), the opt-in persistent UI dumper. Claude Code plugin: [plugin/README.md](../plugin/README.md).
- Development: [Contributing](../CONTRIBUTING.md). Getting help: [Support](../SUPPORT.md).

## Scope

Swipium is a local stdio MCP server for emulators and simulators:

- Android Emulator on macOS and Linux (Windows is experimental and untested).
- iOS Simulator on macOS.
- Evidence, app maps, flows, and test suites stored locally.

Real devices and cloud execution are outside the current scope.
