<p align="center">
  <img src="docs/assets/swipium-lockup-ink-on-light.png" alt="Swipium" width="420">
</p>

# Swipium

An MCP server that lets coding agents QA mobile apps on Android Emulators and iOS Simulators.

[![npm version](https://img.shields.io/npm/v/swipium.svg)](https://www.npmjs.com/package/swipium)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Node >= 22.12](https://img.shields.io/badge/node-%3E%3D22.12-brightgreen.svg)](https://nodejs.org)
[![MCP](https://img.shields.io/badge/MCP-server-black.svg)](https://modelcontextprotocol.io)
[![Platform](https://img.shields.io/badge/platform-Android%20Emulator%20%2B%20iOS%20Simulator-blue.svg)](https://swipium.com)

Swipium gives a coding agent (Claude Code, Codex, Cursor, Gemini CLI, VS Code and other MCP clients) what it needs to test your app: build it, launch it, use it like a person would, and report what broke. The goal is to catch the broken login before TestFlight or Play Console does.

## Why Swipium

An agent can already call `adb` and `simctl`, or tap through a device-control MCP server. Then it has to judge by itself whether the app works. Swipium adds the QA part:

- **A verdict with evidence.** A run ends in SHIP, CAUTION or BLOCK, with the screenshots, logs and steps behind it. A run that tested nothing, or got stuck on the login, is never SHIP.
- **Consent.** Builds, boots, installs and data wipes ask you first and show what will run.
- **Repeatable flows.** Save a run as a YAML flow and replay the same steps later.
- **Before and after.** Run one flow on the broken build and on the changed one, to [check a fix](#check-a-fix).

## Quickstart

You need Node.js 22.12+ and an Android Emulator or, on macOS, an iOS Simulator ([requirements](#requirements)).

**1. Register Swipium.** From your app's repository:

```bash
npx -y swipium init claude --scope project --apply
```

For another client, use `init codex`, `cursor`, `vscode`, `gemini`, `claude-desktop` or `windsurf` with `--apply`. Leave out `--apply` to preview; nothing is written.

It ends by telling you what works on this machine (Android, iOS, or iOS visual only, with the command that fixes it) and what to do next.

**2. Restart the client.** With `--scope project`, Claude Code asks you to approve the `swipium` server from `.mcp.json`.

**3. Paste this into the chat:**

```text
Use Swipium to smoke test this app: call qa_test_this with goal "smoke" and waitForCompletion true, poll qa_job_status while it runs, then summarize the report.
```

With the skill that `init` installs for Claude Code and Codex, "test this app with Swipium" is enough. `goal: "smoke"` is the fastest run; without a `goal`, `qa_test_this` runs the smoke check and then tries to generate a test suite, and `mode: "plan"` previews a run with no side effects. To check the setup again, run `npx -y swipium verify`.

Good to know:

- **Codex** has one user-wide config, and the entry `init codex` writes there pins one project. In a second repository, `init codex --apply` leaves that entry alone, prints the line to edit and exits with status 1 ([Codex setup](docs/mcp-server.md#codex)).
- **Fewer prompts:** `init claude --trust-local` (local or user scope) pre-approves the consent actions that run no project code. Builds, Metro and WebDriverAgent still ask.
- **Headless runs** (`codex exec`, `claude -p`, CI) answer consent prompts automatically, so boots, installs and builds don't run unless you pre-approve them ([Headless runs](docs/mcp-server.md#headless-runs)).
- **`PROJECT_ROOT_UNRESOLVED`?** Name the app's absolute path in your prompt or set `SWIPIUM_PROJECT_ROOT` ([Project root](docs/concepts.md#project-root)).
- **Other ways to install:** a Claude Code [plugin](plugin/README.md), the [MCP Registry](https://registry.modelcontextprotocol.io) (`io.github.GeroPalombo/swipium`), or a [manual config](docs/mcp-server.md#manual-configuration).

## What you'll see

- **One approval prompt** listing the exact build, boot, and install commands. Clients with MCP elicitation show a real prompt; others return `requiresConsent`, which the agent must relay to you.
- **The first build can take minutes.** The run is a background job. `waitForCompletion` waits up to about 45 s by default (about 105 s with the `SWIPIUM_MAX_WAIT_MS=110000` that `init claude` sets). A `qa_job_status` poll returns at once unless the agent passes `waitMs`; Swipium tells it to pass 45000, and a poll is capped at 50 s (110 s with that setting).
- **Two states.** The job `status` is `running`, `done`, `failed`, or `cancelled`. The run's `result.state` is `completed` or `needs_input` (job `done`), or `blocked` or `unsafe` (job `failed`). `needs_input` means one question for you, such as login credentials.
- **A report** with separate verdicts for the app, coverage, and Swipium itself. A completed run inlines a short head (verdict, failures with their failing step and screenshot URI) and saves `report.md` for the agent; a blocked run names the fix. For you there is `report.html`: one self-contained page with the verdict, each failure with its screenshot and log, and the step timeline, which opens offline in any browser (the agent gives you its path, `reportHtmlPath`; [what's in it](docs/concepts.md#whats-in-a-report)).

<img src="docs/assets/report-html.png" alt="Swipium report.html for a failed run (sample data): a red Release gate: BLOCK banner with the reason and next action, then the failing checkout workflow with its screenshot of a React Native red screen, failing step #6 tap &quot;Pay&quot; and code REDBOX" width="720">

### A session, abbreviated

```text
You:    Smoke test this app on Android with Swipium.
Agent > qa_test_this { goal: "smoke", waitForCompletion: true }      (runs by default)
        🔐 Consent required (low): • boot_emulator: emulator -avd Pixel_8_API_35 -no-audio -no-snapshot-save -no-boot-anim -gpu auto -no-window
                                   • install_apk: adb -s <Pixel_8_API_35 once booted> install -r -g android/app/.../app-release.apk
You:    Approve                                               (one prompt covers boot + install)
        state: "running", sessionId: "3f9c2a1b", jobId: "a41c09e2"
Agent > qa_job_status { sessionId: "3f9c2a1b", jobId: "a41c09e2", waitMs: 45000 }
        status: "done", result.state: "completed"
        reportHead: "RELEASE RISK: SHIP … Health: native OK, app OK … Open the report: …/report/report.html"
        nextRecommendedAction: { tool: "none", args: { reportHtmlPath: "…/report/report.html" } }   (relay reportHead)
Agent:  The app launched and passed the smoke checks with no crashes or error screens.
```

Two calls: start the run and wait for it. The result carries the report head inline, so the agent relays it and gives you `report.html`; `report.md` holds the same summary. The report behind that summary, rendered with `npx swipium report --latest --format markdown`, includes:

```markdown
**Release risk: 🟢 SHIP**

**App status:** PASS - No high-severity app/native finding observed in this run.
**Coverage status:** COVERED - Structured smoke/workflow evidence was collected.
**Tool status:** PASS - No Swipium/MCP limitations or tool errors recorded in this run.
```

## Check a fix

Your agent says the login is fixed. To check it, Swipium runs the same flow on the build with the bug and on the changed one:

```yaml
name: login works
steps:
  - assertVisible: "Sign in"        # where the flow starts
  - inputText: { into: "Email", text: "${SWIPIUM_TEST_EMAIL}" }
  - inputText: { into: "Password", text: "${SWIPIUM_TEST_PASSWORD}" }
  - tap: "Log in"
  - waitForVisible: "Welcome"       # what the bug prevents
```

```text
Agent > qa_flow_run { sessionId, flowYaml, prove: "before", reset: "clear_data" }     (build with the bug)
        state: "reproduced", proofId: "p_7f3a91c2"                                    (failed 2 of 2)
        ... changes the code, builds and installs the app ...
Agent > qa_flow_run { sessionId, proofId: "p_7f3a91c2", prove: "after" }              (changed build)
        state: "fixed", reportHtmlPath: "…/report/report.html"                        (passed 3 of 3)
```

Each call asks for one approval and runs as a job; the states above are the job's result. If the code is already changed, run `after` first and `before` on an older build. Without a build that shows the bug the result is `passes_now`, not `fixed`.

`fixed` means that the flow failed on one version of the app and passes on another. It does not prove what caused the bug. States, rules and limits: [Fix check](docs/flows.md#fix-check).

## Starter prompts

| Goal | Prompt |
| --- | --- |
| Smoke test | "Use Swipium to smoke test this app: qa_test_this with goal smoke and waitForCompletion, then summarize the report." |
| Test login | "Use Swipium to test login: qa_test_this with goal test_login and waitForCompletion, then tell me whether the login passed and show me the evidence." (set `SWIPIUM_TEST_EMAIL` and `SWIPIUM_TEST_PASSWORD` in the server `env` first, so the password never goes through the chat) |
| Reproduce a bug | "Use Swipium to reproduce this bug with goal reproduce_bug and goalText: 'checkout button does nothing after adding a coupon'. Attach the evidence." |
| Check a fix | "Use a Swipium fix check on the login bug: run the flow on the current build with prove before, fix the code, install the new build, then run prove after and give me the result and its reason." |
| Save a flow | "Turn the last Swipium run into a flow named login-smoke with qa_generate and save it." |
| Release gate | "Run Swipium with goal release_gate and tell me whether the release gate passes." |

Clients that support MCP prompts can use the built-in ones instead: `swipium_setup_check`, `swipium_guardrail_validation`, `swipium_full_smoke`, `swipium_bug_repro`, `swipium_test_feature`, `swipium_generate_suite`, and `swipium_convert_run_to_flow`.

## Requirements

- **Node.js 22.12 or newer.**
- **Android:** platform-tools, the Emulator and at least one AVD, usually set up through Android Studio. macOS or Linux; Windows is experimental and untested.
- **iOS:** macOS, Xcode and a simulator. That alone is visual only: launch, screenshots and image checks. To read the UI tree, tap and type, Swipium needs WebDriverAgent, which ships with Appium's XCUITest driver:

  ```bash
  npm install -g appium && appium driver install xcuitest
  ```

  Then ask the agent to set it up with `qa_wda`; it builds and starts WebDriverAgent on your simulator after you approve ([details](docs/requirements.md#webdriveragent-ios)).
- **Your app:** React Native, Expo, Flutter or native, as a project Swipium can build or as a built APK, `.aab` or simulator `.app`. Debug React Native and Expo builds also need Metro, which Swipium can start.

Emulators and simulators only: physical devices are refused ([why](docs/physical-devices.md)). What each kind of app needs, how the SDK is found and the supported MCP protocol versions are in **[docs/requirements.md](docs/requirements.md)**.

## How it works

```text
qa_test_this {waitForCompletion:true}  >  consent  >  job
  ├─ still running      >  qa_job_status {waitMs:45000} until it ends
  ├─ completed          >  relay reportHead (inline), give the report.html path
  ├─ blocked / unsafe   >  the fix in nextRecommendedAction
  └─ needs_input        >  ask you one question  >  qa_continue_from_blocker (resumes the run)
```

`qa_test_this` finds or builds the app, boots an emulator or simulator, installs and launches the app, runs a smoke check (plus exploration or suite generation, per `goal`), and always writes a report. Failures carry a `failureCode` that `qa_explain_blocker` explains. For hands-on work the agent opens a session (`qa_start_session`), reads the screen with `qa_snapshot`, acts on element refs such as `@e3` (stable while the element stays on screen), and batches 3 or more known steps in one `qa_flow_run {flowYaml}`.

Concepts, explained in **[docs/concepts.md](docs/concepts.md)**:

- **[Project root](docs/concepts.md#project-root):** the repository under test, from the `projectRoot` argument, MCP roots, `SWIPIUM_PROJECT_ROOT`, `CLAUDE_PROJECT_DIR`, or the server's working directory.
- **[Consent](docs/concepts.md#consent):** builds, boots, installs, data wipes, network changes, and repo-supplied commands need your single-use approval.
- **[Sessions and jobs](docs/concepts.md#sessions-and-jobs):** a session holds one run's device, app, and evidence; long work is a job you poll.
- **[Secrets and redaction](docs/concepts.md#secrets-and-redaction):** credentials are redacted from text output; screenshots are not.
- **[iOS modes](docs/concepts.md#ios-modes):** visual-only through `simctl`, or full interaction with WDA.
- The **app map** is Swipium's durable memory of your app's screens; a **flow** is a replayable YAML script ([docs/flows.md](docs/flows.md)); a **POM suite** is a generated page-object test suite. See the [glossary](docs/concepts.md#glossary).

## Tools

Grouped by capability (`qa_status` without arguments returns the same groups). Every tool's parameters and behavior are in **[docs/tools.md](docs/tools.md)**; `swipium verify` lists what your installed version exposes.

| Group | Tools |
| --- | --- |
| Start | `qa_test_this`, `qa_status`, `qa_job_status`, `qa_job_cancel`, `qa_explain_blocker`, `qa_continue_from_blocker`, `qa_get_artifact` |
| Setup | `qa_doctor`, `qa_start_session`, `qa_prepare_target`, `qa_prepare_ios_target`, `qa_ios`, `qa_wda` |
| Build | `qa_resolve_target`, `qa_resolve_artifact`, `qa_build`, `qa_bundletool` |
| Device | `qa_device_info`, `qa_orientation`, `qa_geolocation`, `qa_network`, `qa_metro`, `qa_app_control`, `qa_screen_record` |
| Drive | `qa_snapshot`, `qa_inspect`, `qa_act`, `qa_clear_overlay`, `qa_check_health`, `qa_screenshot`, `qa_note`, `qa_visual`, `qa_wait` |
| Run | `qa_smoke`, `qa_explore`, `qa_report` |
| App map | `qa_app_map_build`, `qa_app_map_read`, `qa_app_map_query`, `qa_app_map_feature_scope`, `qa_app_map_update` |
| Feature | `qa_test_feature` |
| Flows | `qa_flow_check`, `qa_flow_run`, `qa_flow_compile`, `qa_flow_repair` |
| Generate | `qa_generate` |
| Test suite | `qa_suite_read`, `qa_suite_update`, `qa_suite_generate`, `qa_suite_export`, `qa_suite_lint` |
| Issues | `qa_issue_log`, `qa_mobile_audit` |
| First run | `qa_first_run` |

Every tool carries MCP annotations: read-only tools declare `readOnlyHint:true` and `openWorldHint:false` (so clients can auto-approve them); the rest also declare `destructiveHint` and `idempotentHint`.

## Where results go

- **`<your repo>/.swipium/`** holds the app map, flows, fix checks, test suite, issue ledger and your configuration.
- **`~/.swipium/runs/`** holds each session's evidence and reports. Sessions older than 30 days are pruned, except the newest 20 per project (both limits are configurable).

Details, including what is added to `.gitignore` and how `scan` treats your config: [docs/configuration.md](docs/configuration.md#where-results-go).

## Configuration & environment variables

Most setups need no configuration. These are the variables people set most, in the MCP server's `env` block:

| Variable | Purpose |
| --- | --- |
| `SWIPIUM_PROJECT_ROOT` | The app to test, when the client doesn't say (absolute path). |
| `SWIPIUM_TEST_EMAIL`, `SWIPIUM_TEST_PASSWORD` | The test account, so no password goes through the chat. |
| `ANDROID_HOME`, `JAVA_HOME` | Custom SDK and JDK locations. |
| `SWIPIUM_DEVICE` | Pins the server to one emulator or simulator. |
| `SWIPIUM_CONSENT_PREAPPROVE` | Consent actions approved without a prompt, for headless runs. |

The complete list is in **[docs/configuration.md](docs/configuration.md)**. Codex forwards only the names listed in its `env_vars` line, which `init codex` writes.

## CLI reference

| Command | What it does |
| --- | --- |
| `swipium` | Start the stdio MCP server (what clients launch). |
| `swipium init <client> [--apply]` | Preview or write a client registration. |
| `swipium verify` | Check that the server starts, and what each platform still needs. |
| `swipium scan [path]` | Print a readiness report for a project. |
| `swipium report --format <format>` | Render a saved report. |
| `swipium suite <lint\|compile\|init>` | Check a generated test suite or compile it into flows. |
| `swipium gc` | Delete old session data. |

Options and exit codes are in **[docs/cli.md](docs/cli.md)**.

## CI

`swipium report` renders a finished run as a self-contained HTML report, JUnit, a GitHub job summary, Markdown, JSON, or (experimental) SARIF; `--fail-on-gate` fails the job when the `.swipium/policy.json` release gate blocks. The CLI does not drive devices: CI still needs an agent (such as `claude -p`) calling the MCP tools, including `qa_flow_run` to replay saved flows. Nobody answers consent prompts in CI, so either install the app in the workflow before the agent step (safest) or [pre-approve](docs/ci-reports.md#pre-approving-consents-in-ci) the exact actions the agent needs. Recipe: **[docs/ci-reports.md](docs/ci-reports.md)**.

## Upgrading

Restart your MCP client after every upgrade; a client still running the old server gets `STALE_CLIENT` errors. What changed in each version, and what to do about it, is in **[docs/upgrading.md](docs/upgrading.md)** and the [CHANGELOG](CHANGELOG.md).

## Troubleshooting

Run `npx -y swipium verify` first. Every tool error has a `failureCode`, `nextSteps` and `retrySafe`, and `qa_explain_blocker` explains any code. The ones you are most likely to meet:

| `failureCode` | What to do |
| --- | --- |
| `PROJECT_ROOT_UNRESOLVED` | Name the app's absolute path in the prompt, or set `SWIPIUM_PROJECT_ROOT`. |
| `STALE_CLIENT` | Restart the MCP client. |
| `ADB_NOT_FOUND` | Install the Android SDK, or set `ANDROID_HOME` in the server `env`. |
| `METRO_REQUIRED` | Start Metro (`qa_metro {action:"start"}` or `npx expo start`), then retry. |
| `WDA_UNREACHABLE` | Set up WebDriverAgent with `qa_wda` ([how](docs/requirements.md#webdriveragent-ios)), or use `goal:"smoke"`, which works visual only. |

More codes and fixes are in **[docs/troubleshooting.md](docs/troubleshooting.md)**; client problems are in [docs/mcp-server.md](docs/mcp-server.md#troubleshooting).

## Security

Swipium is a local stdio process and the server opens no network port. A WebDriverAgent it manages for iOS takes commands on 127.0.0.1 only, but its MJPEG screen stream (port = WDA port + 1000, for example 9101) listens on every network interface, because WebDriverAgent can't restrict it; use a firewall on untrusted networks. Actions with side effects need your [consent](docs/concepts.md#consent); each approval is single-use and bound to its session, and only the server's own environment can pre-approve actions (`SWIPIUM_CONSENT_PREAPPROVE`), never a repository file or the model. Known secret values are [redacted](docs/concepts.md#secrets-and-redaction) from snapshots, artifacts, and reports, and generated output is checked for leaked secrets. A cloned repository's `.swipium/` is treated as untrusted: repo-supplied commands are shown verbatim in the consent prompt, flows read only `SWIPIUM_*` variables, and Swipium never runs `git`. Screenshots are never redacted, so use `qa_start_session { sensitive: true }` to refuse all screen captures when that matters. Details: [Threat Model](THREAT_MODEL.md). Report vulnerabilities privately per the [Security Policy](SECURITY.md).

## Contributing and license

See [CONTRIBUTING.md](CONTRIBUTING.md), [SUPPORT.md](SUPPORT.md), the [docs index](docs/README.md), and the [CHANGELOG](CHANGELOG.md). MIT licensed; see [LICENSE](LICENSE).
