# Requirements

What Swipium needs on your machine and from your app. `npx -y swipium verify` checks it and prints one status per platform.

**Node.js 22.12 or newer.** On an older Node.js the server prints a warning on stderr and `swipium verify` fails. Swipium works with emulators and simulators only; physical devices are refused with `PHYSICAL_DEVICE_UNSUPPORTED` ([why](physical-devices.md)). Structured iOS automation needs WebDriverAgent 6.0 or newer; without it an iOS Simulator is visual-only ([how to install it](#webdriveragent-ios)).

**MCP:** a stdio server that speaks protocol revisions 2025-06-18, 2025-11-25 and 2026-07-28; the client's first message picks one. Claude Code 2.1.285 and later connect on 2026-07-28, Codex 0.146 on 2025-06-18. Any stdio MCP client should work ([protocol versions](mcp-server.md#protocol-versions)).

| Host | Android Emulator | iOS Simulator |
| --- | --- | --- |
| macOS | Supported | Supported (Xcode with a Simulator runtime) |
| Linux | Supported | Not available |
| Windows | Experimental and untested; some process-cleanup helpers rely on `ps` | Not available |

| Your app | What Swipium needs |
| --- | --- |
| React Native / Expo, debug build | Metro serving this project's JS bundle. `qa_metro` can start it (consent-gated); otherwise the run stops with `METRO_REQUIRED`, on Android and for iOS simulator builds without an embedded bundle alike. A Metro on port 8081 serving another project is `METRO_WRONG_PROJECT`. Expo dev-client builds must be connected to Metro by hand for now; when this project's Metro is already serving, the blocker gives the dev-client deep link to open. |
| React Native / Expo release, or native Android / iOS | An installable artifact (APK or `.aab` for Android, a simulator `.app` for iOS; a device `.ipa` is refused) or a project Swipium can build. |
| Expo managed (no `android/` or `ios/`) | Nothing extra: the build (`npx expo run:android --device <AVD>` or `npx expo run:ios`, consent-gated) generates the native project first. If that prebuild step fails, the build fails with `EXPO_PREBUILD_REQUIRED`; run `npx expo prebuild` yourself and retry. |
| Only a built app, no source | Put the simulator `.app` or the `.apk` in a directory and pass that directory as `projectRoot` ([Testing a prebuilt build](concepts.md#project-root)). |
| Flutter | A buildable Flutter project, or a built APK / `.app`. |

- **Android:** platform-tools, the Emulator, and at least one AVD (usually via Android Studio). `adb` on your `PATH` is used if present, else the SDK copy from `$ANDROID_HOME`, `$ANDROID_SDK_ROOT`, or the default SDK location (`~/Library/Android/sdk`, `~/Android/Sdk`, `%LOCALAPPDATA%\Android\Sdk`). The `emulator` binary that boots AVDs and `aapt2` come from the SDK first. `.aab` files need bundletool.
- **iOS (macOS only):** Xcode and a simulator. Taps, typing, and UI-tree snapshots need **WebDriverAgent** (WDA, the on-simulator automation server Appium uses); without it iOS is visual-only. See [WebDriverAgent](#webdriveragent-ios).

## WebDriverAgent (iOS)

Swipium doesn't download WebDriverAgent. Its source ships with Appium's XCUITest driver, so install that once. The driver is installed with the Appium CLI:

```bash
npm install -g appium && appium driver install xcuitest
```

If you already have the Appium CLI, the second command is enough. Swipium uses the WebDriverAgent project from that driver, not Appium itself: no Appium server has to run.

Then the agent builds and starts it for a simulator (the build is cached per project, so later starts skip it). It needs a `sessionId` from `qa_start_session` and a simulator UDID or name (`qa_ios {sessionId, action:"list"}` lists them):

```text
qa_wda {sessionId, action:"setup", device:"<simulator UDID>"}     asks for consent, then runs as a job (poll qa_job_status)
qa_wda {sessionId, action:"attach", device:"<simulator UDID>"}
```

**Where `setup` looks**, first match wins:

1. The `wdaProjectPath` argument, a path to `WebDriverAgent.xcodeproj`.
2. The driver under `$APPIUM_HOME`, then `~/.appium` (where `appium driver install` puts it).
3. A global npm install: `appium-xcuitest-driver` or `appium-webdriveragent` in npm's global `node_modules`.

A `WebDriverAgent.xcodeproj` inside your repository, or one named by `WDA_PROJECT_PATH` or `WEBDRIVERAGENT_PROJECT`, is reported by `qa_doctor` and `qa_wda` status but not built on its own: pass it as `wdaProjectPath`. When nothing is found, `setup` fails with `NO_ARTIFACT` and prints the install command. If you installed the driver with a custom `APPIUM_HOME`, set the same `APPIUM_HOME` in the server `env`.

Without WebDriverAgent, `swipium verify` says `iOS: visual only`: Swipium can launch the app, take screenshots and compare images, but it can't read the UI tree, or tap and type by element ([iOS modes](concepts.md#ios-modes)).
