# Support

## Where to get help

Open a [GitHub issue](https://github.com/GeroPalombo/swipium/issues/new/choose) for:

- Bugs.
- A wrong verdict: a report that passes a broken app, or fails a working one.
- Emulator, simulator, or client setup problems.
- Feature requests, documentation gaps, and any other feedback.

Email hi@swipium.com for:

- Security vulnerabilities (see [SECURITY.md](SECURITY.md)).
- Anything that should not be public.

Never post vulnerabilities, credentials, or private project data in a public issue.

Before opening an issue, check [Requirements](docs/requirements.md), [Troubleshooting](docs/troubleshooting.md), the [failure-code catalog](docs/tools.md#failure-codes), and, for client setup, [docs/mcp-server.md](docs/mcp-server.md). After an upgrade, work through the [Upgrading](docs/upgrading.md) checklist for your version. Many setup problems are solved by restarting the MCP client, or by setting `SWIPIUM_PROJECT_ROOT` or `ANDROID_HOME` in the server's `env` block (see [Configuration](docs/configuration.md)). Codex passes the server only a small set of environment variables, so add the `env_vars` line that `swipium init codex` prints (`qa_doctor` flags this under Codex).

## What to include

- **Swipium version:** the output of `swipium --version` (or `npx -y swipium --version`).
- **Node.js version:** `node --version`.
- **Host OS and version:** macOS, Linux, or Windows.
- **MCP client and version:** Claude Code, Codex, Gemini CLI, Cursor, VS Code, Claude Desktop, Windsurf, or another.
- **Target:** Android Emulator (API level, AVD) or iOS Simulator (iOS version, device), and for iOS whether WebDriverAgent was running.
- **The output of `npx -y swipium verify --json`.** It lists versions and setup checks, not credentials, but it can contain local paths with your user name and the names of your emulators, so read it before you paste it. `qa_doctor`, run from your client, has more detail and also shows the project path.
- **The failing tool call or command** and its `failureCode`, if the result has one.
- **The head of the report**, if the run made one: the lines from `RELEASE RISK` on. It names your screens and flows and ends with local file paths.
- **Steps to reproduce**, as small as you can make them.
- Redacted logs or screenshots when they help.

Remove real credentials, production tokens, private app binaries, customer data, and confidential screenshots first. Screenshots are never redacted automatically, and UI trees and logs can contain private app data.

## Support scope

Supported: the public Swipium tool surface on Android Emulators (macOS and Linux) and iOS Simulators (macOS). Windows is experimental and untested.

Physical devices are out of scope and are refused by design (see [docs/physical-devices.md](docs/physical-devices.md)). Questions about them, or about debugging a specific private app, are welcome but not guaranteed an answer.
