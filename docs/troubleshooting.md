# Troubleshooting

Start with `npx -y swipium verify`: it checks that the server starts and says what each platform still needs. Client setup problems (tools missing, timeouts, Codex) are in [mcp-server.md](mcp-server.md#troubleshooting).

Every error has a `failureCode`, `nextSteps`, and `retrySafe`. `qa_explain_blocker` explains any code, `qa_doctor` checks the toolchain, and the full catalog is in [docs/tools.md](tools.md#failure-codes).

| `failureCode` | Meaning | What to do |
| --- | --- | --- |
| `PROJECT_ROOT_UNRESOLVED` | Swipium can't tell which app to test. | Name the absolute path in the prompt or set `SWIPIUM_PROJECT_ROOT` ([project root](concepts.md#project-root)). |
| `STALE_CLIENT` | The client runs a pre-upgrade server or uses a removed tool. | Restart the MCP client. |
| `ADB_NOT_FOUND` | Android platform-tools can't be found. | Install them via Android Studio; set `ANDROID_HOME` in the server `env` for GUI clients or non-default locations. |
| `NO_DEVICE` | No emulator is online and none can be booted, the requested device doesn't exist, or the bound device went away. | Create an AVD or iOS Simulator; `qa_test_this` boots it for you. |
| `DEVICE_PINNED` | The call names a device other than the one `SWIPIUM_DEVICE` pins. | Omit `device`, or change `SWIPIUM_DEVICE` in the server env. |
| `PHYSICAL_DEVICE_UNSUPPORTED` | Only a real phone is available. | Start an emulator, or unplug the phone. |
| `METRO_REQUIRED` | A debug RN/Expo build needs Metro serving. | Start Metro (`qa_metro {action:"start"}` or `npx react-native start` / `npx expo start`), then retry. If Metro is already serving and an Expo dev client just isn't connected, open the deep link the blocker gives (or tap the server in the dev client). |
| `METRO_WRONG_PROJECT` | The Metro on port 8081 serves another project. | Stop the other project's Metro, start this project's, then retry. |
| `EXPO_PREBUILD_REQUIRED` | Generating the Expo native project failed during the build. | Run `npx expo prebuild` to see the error, fix it, then retry. |
| `WDA_UNREACHABLE` | WebDriverAgent isn't running or answering (or hung after the launch). | Not running: `qa_wda {sessionId, action:"setup", device:"<simulator UDID>"}`, then `attach` with the same `device`. Hung: `stop` first, then `setup` and `attach`. Not installed: `npm install -g appium && appium driver install xcuitest` ([WebDriverAgent](requirements.md#webdriveragent-ios)). For a plain smoke check, use `goal:"smoke"`, which works visual-only. |
| `DEVICE_UNRESPONSIVE` | The Android emulator didn't answer adb in time (stalled or overloaded); an input may have partly landed. | `qa_screenshot` to see the screen, then restart the app or the emulator and retry. |
| `BACKEND_UNSUPPORTED` | The action needs WDA (iOS visual-only mode). | Set WDA up with `qa_wda` (`setup`, then `attach`), or use `qa_visual` and `qa_screenshot`. |
| `CONSENT_DECLINED` / `CONSENT_CANCELLED` / `CONSENT_REFUSED` | Nothing ran: you declined, the prompt was dismissed, timed out or failed (`elicitationFailure` says why), or `SWIPIUM_REQUIRE_ELICITATION=1` blocked it. | Re-call for a fresh prompt if you want the action. `likelyAutomatic: true` means a headless client answered in under 1.5 s: don't loop, pre-approve the named `action` with `SWIPIUM_CONSENT_PREAPPROVE` ([Headless runs](mcp-server.md#headless-runs)). |
| `NOT_TESTED` | The run never reached or exercised the app (a launch plus an agent's pass note is not a test), so its report fails the release gate. | Fix the blocker the report names, or run `qa_smoke` or a flow, then re-run. |
| `BLANK_SCREEN` | The app showed no UI after launch (about 15 s, up to 30 s while Metro is serving), or was still on its splash or loading screen at the end of the wait, so the launch is not verified. | Check that Metro serves the bundle (`qa_wait {for:"metro_ready"}`) and read the logs (`qa_device_info {logs:{buffer:"crash"}}`). A canvas or game screen with no accessibility nodes looks blank too: check it with `qa_visual`. |
| `TEXT_INPUT_MISMATCH` | After typing, the field holds other text (reordered, characters dropped, or old text left). | Snapshot again and retry the whole value in replace mode (never repeat a failed append); type long text in shorter parts. A max length or input mask that only cuts or reformats the text is a warning, not this code. |
| `BUDGET_EXHAUSTED` | The session's action, screenshot, or time budget is spent; the call did nothing (`ok:false`). | Call `qa_report`, or start a session with a larger `budget`. |
| `CANCELLED` | The call or job was cancelled. Not a failure, never recorded as a finding. | Re-call if you still want it. Cancelling a call doesn't stop a background job; `qa_job_cancel` does. |
| `INVALID_ARGUMENT` | An undeclared, missing, or wrong-typed argument, an unknown `sessionId`, `jobId` or artifact URI, or a tool hidden by `SWIPIUM_TOOLS=core`. Nothing ran. | Fix the argument; the result lists `acceptedParameters`. Over-large `waitMs` / `timeoutMs` values are clamped to the cap (50000 by default) with a note, not rejected. |
| `STALE_REF` | The `@eN` ref's element is no longer on screen. | Take a new `qa_snapshot`, or use one of the `candidates` in the error. |

If tool calls time out in the client, raise its tool timeout (Codex `tool_timeout_sec = 600`): waits and job polls end within about 50 s, but a few synchronous steps, such as a large `qa_ios install`, long saved flows in `qa_smoke`, or `qa_mobile_audit`, can take longer.
