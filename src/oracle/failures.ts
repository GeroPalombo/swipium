// Failure taxonomy. Every failure Swipium can detect maps to a
// stable code with: a bucket (so qa_report can group failures the way a developer triages them),
// a severity, a default retry-safety, and an actionable recovery line. This turns "something
// failed" into "this class of failure, here's whether to retry, here's the fix". The
// structured/actionable error practice, applied to mobile QA.
//
// Buckets (what a developer does about it):
//   app_bug        : the app is broken; fix the app.
//   environment    : device/toolchain/network/build setup; fix the environment.
//   missing_data   : a precondition / test account / fixture is absent; provide it.
//   mcp_limitation : automation couldn't proceed (opaque UI, stale ref, overlay); adjust approach.
//   unsafe_refused : a guardrail intentionally refused a destructive action; expected, not a bug.

export type FailureBucket = 'app_bug' | 'environment' | 'missing_data' | 'mcp_limitation' | 'unsafe_refused';

// Likely owner of a failure: who acts to fix it. Distinct from the bucket,
// which is how a developer triages it. `swipium` = Swipium can often fix it itself.
export type FailureOwner = 'app' | 'environment' | 'swipium' | 'user';

export type FailureCode =
  // app_bug
  | 'NATIVE_CRASH'
  | 'ANR'
  | 'ERROR_BOUNDARY'
  | 'REDBOX'
  | 'LOGBOX'
  | 'BACKEND_ERROR'
  | 'BLANK_SCREEN'
  | 'INFINITE_SPINNER'
  | 'ASSERTION_FAILED'
  // environment
  | 'NO_DEVICE'
  | 'ADB_NOT_FOUND'
  | 'NO_ARTIFACT'
  | 'INVALID_FLOW'
  | 'WRONG_ARCH'
  | 'INSTALL_FAILED'
  | 'BUNDLE_ID_NOT_FOUND'
  | 'SIMULATOR_RUNTIME_MISSING'
  | 'SIMULATOR_BOOT_FAILED'
  | 'SIMULATOR_BOOT_TIMEOUT'
  | 'EMULATOR_BOOT_FAILED'
  | 'DEVICE_NOT_READY'
  | 'DEVICE_UNRESPONSIVE'
  | 'MULTIPLE_DEVICES'
  | 'DEVICE_PINNED'
  | 'DEV_SERVER_DOWN'
  | 'NETWORK_SERVICE_UNAVAILABLE'
  | 'NETWORK_OFFLINE'
  | 'WRONG_FOREGROUND'
  | 'WDA_UNREACHABLE'
  | 'WDA_BUILD_FAILED'
  | 'WDA_SIGNING_FAILED'
  | 'WDA_START_FAILED'
  | 'WDA_SESSION_FAILED'
  | 'WDA_SOURCE_SLOW'
  | 'WDA_APP_NOT_IDLE'
  | 'WDA_HIERARCHY_TOO_LARGE'
  | 'WDA_XPATH_REFUSED'
  | 'WDA_MAIN_THREAD_BUSY'
  | 'WDA_PORT_CONFLICT'
  | 'STALE_WDA_DEVICE'
  | 'PERMISSION_DIALOG'
  | 'NATIVE_ALERT'
  | 'SEED_FAILED'
  | 'ARTIFACT_PATH_UNWRITABLE'
  | 'REPORT_UPLOAD_SKIPPED'
  | 'SECRET_ARTIFACT_IN_EVIDENCE'
  | 'SECRET_IN_GENERATED_OUTPUT'
  | 'VISUAL_MASKING_STATUS_MISSING'
  | 'EVIDENCE_RETENTION_UNDECLARED'
  | 'OCR_NOT_CONFIGURED'
  | 'OCR_PROVIDER_FAILED'
  | 'FLOW_NOT_FOUND'
  // missing_data
  | 'AUTH_GATE'
  | 'MISSING_FIXTURE'
  | 'MISSING_SECRET'
  // mcp_limitation
  | 'VISUAL_ONLY_SCREEN'
  | 'VISUAL_LOCATOR_DRIFT'
  | 'SNAPSHOT_FAILED'
  | 'SNAPSHOT_TOO_DEEP'
  | 'UI_IDLE_TIMEOUT'
  | 'STALE_REF'
  | 'INVALID_SELECTOR'
  | 'AMBIGUOUS_SELECTOR'
  | 'ELEMENT_NOT_FOUND'
  | 'ELEMENT_NOT_HITTABLE'
  | 'KEYBOARD_OBSTRUCTION'
  | 'KEYBOARD_NOT_DISMISSIBLE'
  | 'TEXT_INPUT_UNSUPPORTED'
  | 'TEXT_INPUT_MISMATCH'
  | 'WEBVIEW_UNAVAILABLE'
  | 'ANIMATION_IDLE_BLOCKED'
  | 'NO_CHANGE_LOOP'
  | 'OVERLAY_OBSTRUCTION'
  | 'STALE_CLIENT'
  | 'BACKEND_UNSUPPORTED'
  // unsafe_refused
  | 'BUNDLE_LOSS_REFUSED'
  | 'DESTRUCTIVE_REFUSED'
  | 'GIT_SCOPE_FORBIDDEN'
  | 'UNSAFE_ACTION_REFUSED'
  | 'CONSENT_DECLINED'
  | 'CONSENT_CANCELLED'
  | 'CANCELLED'
  | 'CONSENT_REFUSED'
  | 'PHYSICAL_DEVICE_UNSUPPORTED'
  | 'VISUAL_PATH_REFUSED'
  | 'CAPTURE_WITHHELD_SECURE'
  | 'SENSITIVE_MODE_REFUSED'
  // --- project detection ---
  | 'NOT_MOBILE_PROJECT'
  | 'MONOREPO_TARGET_AMBIGUOUS'
  | 'PROJECT_ROOT_EMPTY'
  | 'PROJECT_ROOT_UNRESOLVED'
  | 'UNSUPPORTED_FRAMEWORK'
  // --- artifact resolution / install ---
  | 'NO_BUILD_ARTIFACT'
  | 'MULTIPLE_ARTIFACTS_AMBIGUOUS'
  | 'ARTIFACT_OUTSIDE_ROOT_REQUIRES_APPROVAL'
  | 'BUNDLETOOL_MISSING'
  | 'AAB_NEEDS_BUNDLETOOL'
  | 'AAB_BUILD_APKS_FAILED'
  | 'AAB_DEVICE_SPEC_FAILED'
  | 'AAB_INSTALL_FAILED'
  | 'APK_ARCH_INCOMPATIBLE'
  | 'ANDROID_MIN_SDK_INCOMPATIBLE'
  | 'ANDROID_SIGNATURE_CONFLICT'
  | 'ANDROID_SIGNING_FAILED'
  | 'IPA_INSTALL_UNSUPPORTED'
  | 'IPA_NEEDS_REAL_DEVICE'
  | 'IPA_SIGNING_REQUIRED'
  | 'IOS_APP_WRONG_ARCH'
  | 'IOS_SIMULATOR_APP_MISSING'
  // --- iOS real-device lane ---
  | 'REAL_DEVICE_NOT_CONNECTED'
  | 'REAL_DEVICE_UDID_NOT_PROVISIONED'
  | 'REAL_DEVICE_BUNDLE_ID_MISMATCH'
  | 'REAL_DEVICE_TEAM_MISMATCH'
  // --- build-from-source ---
  | 'BUILD_COMMAND_UNAVAILABLE'
  | 'BUILD_FAILED'
  | 'BUILD_ARTIFACT_UNRESOLVED_AFTER_SUCCESS'
  | 'BUILD_TIMED_OUT'
  | 'DEPENDENCY_INSTALL_REQUIRED'
  | 'EXPO_PREBUILD_REQUIRED'
  | 'GRADLE_FAILED'
  | 'XCODEBUILD_FAILED'
  | 'FLUTTER_BUILD_FAILED'
  // --- runtime ---
  | 'METRO_REQUIRED'
  | 'METRO_FAILED'
  | 'METRO_WRONG_PROJECT'
  | 'DEVICE_BOOT_FAILED'
  | 'APP_LAUNCH_FAILED'
  // --- automation / durability ---
  | 'MISSING_DURABLE_LOCATOR'
  | 'COORDINATE_ONLY_FLOW'
  | 'VISUAL_ONLY_ASSERTION'
  | 'AUTH_REQUIRED'
  | 'MISSING_TEST_DATA'
  // --- tool-local codes (issue ledger, app map, generators, argument validation) ---
  | 'ISSUE_LOG_TOO_VAGUE'
  | 'ISSUE_NOT_FOUND'
  | 'ISSUE_STATE_INVALID'
  | 'ISSUE_EVIDENCE_REQUIRED'
  | 'NO_APP_MAP'
  | 'NO_RECORDED_ACTIONS'
  | 'NOT_TESTED'
  | 'REQUIRED_FLOW_NOT_PASSED'
  | 'BUDGET_EXHAUSTED'
  | 'UNEMITTABLE_STEP'
  | 'INVALID_ARGUMENT'
  // fallback
  | 'UNKNOWN';

export interface FailureInfo {
  bucket: FailureBucket;
  severity: 'low' | 'medium' | 'high';
  /** Default retry-safety: transient/observation failures are safe to retry; app bugs and
   *  mutating/looping failures are NOT (blind retry hides the bug or duplicates side effects). */
  retrySafe: boolean;
  summary: string;
  recovery: string;
  /** Likely owner of the fix. Optional; defaults are derived from the bucket
   *  by `failureOwner()`; set explicitly where it differs from the bucket default. */
  owner?: FailureOwner;
  /** Whether Swipium can plausibly resolve this itself. */
  selfFixable?: boolean;
}

export const FAILURES: Record<FailureCode, FailureInfo> = {
  NATIVE_CRASH: {
    bucket: 'app_bug',
    severity: 'high',
    retrySafe: false,
    summary: 'Native process crashed',
    recovery: 'Capture the crash log (qa_check_health) and fix the crash; do not blindly retry.',
  },
  ANR: {
    bucket: 'app_bug',
    severity: 'high',
    retrySafe: false,
    summary: 'App not responding (ANR)',
    recovery: 'Main thread is blocked. Profile the slow work; retrying will not help.',
  },
  ERROR_BOUNDARY: {
    bucket: 'app_bug',
    severity: 'high',
    retrySafe: false,
    summary: 'App error screen / error boundary',
    recovery: 'A render/runtime error surfaced to the user. Inspect logs and fix the failing screen.',
  },
  REDBOX: {
    bucket: 'app_bug',
    severity: 'high',
    retrySafe: false,
    summary: 'Framework red-box error',
    recovery: 'A fatal JS/runtime error. Read the error text; often a bad bundle or thrown error.',
  },
  LOGBOX: {
    bucket: 'app_bug',
    severity: 'medium',
    retrySafe: true,
    summary: 'Framework warning overlay',
    recovery: 'Non-fatal warning(s). Dismiss with qa_clear_overlay; review before release.',
  },
  BACKEND_ERROR: {
    bucket: 'app_bug',
    severity: 'high',
    retrySafe: false,
    summary: 'Backend/error surface shown to the user',
    recovery: 'An error toast/banner/HTTP-error screen appeared. Check the API response and error handling.',
  },
  BLANK_SCREEN: {
    bucket: 'app_bug',
    severity: 'high',
    retrySafe: false,
    summary: 'Blank/empty screen',
    recovery:
      'Nothing rendered, or only a splash / loading screen. For a debug RN/Expo build, wait until Metro finished bundling (qa_wait { for:"metro_ready" }) and re-run; otherwise check for a failed initial fetch, missing data state, or a swallowed error.',
  },
  INFINITE_SPINNER: {
    bucket: 'app_bug',
    severity: 'high',
    retrySafe: false,
    summary: 'Stuck loading indicator',
    recovery: 'A loading state never resolved. Check the pending request/timeout handling.',
  },
  ASSERTION_FAILED: {
    bucket: 'app_bug',
    severity: 'high',
    retrySafe: false,
    summary: 'Expected UI was not present',
    recovery: 'The asserted text/element was missing. Either a real regression or the flow needs updating for a UI change.',
  },

  NO_DEVICE: {
    bucket: 'environment',
    severity: 'high',
    retrySafe: true,
    summary: 'No online device or bootable emulator',
    recovery:
      'Create an Android AVD (Android Studio > Device Manager, or avdmanager create avd …) or an iOS Simulator (Xcode), then re-run qa_test_this. It boots it for you.',
  },
  ADB_NOT_FOUND: {
    bucket: 'environment',
    severity: 'high',
    retrySafe: true,
    summary: 'adb (Android platform-tools) is not installed or not on PATH',
    recovery:
      'Install Android platform-tools + emulator (Android Studio SDK Manager or sdkmanager), put them on PATH or set ANDROID_HOME, create an AVD, then re-run qa_test_this.',
  },
  NO_ARTIFACT: {
    bucket: 'environment',
    severity: 'high',
    retrySafe: true,
    summary: 'No installable app artifact found',
    recovery: 'Provide an APK path (qa_prepare_target { apk }) or place one under the project.',
  },
  INVALID_FLOW: {
    bucket: 'environment',
    severity: 'high',
    retrySafe: true,
    summary: 'Flow file is missing or invalid',
    recovery: 'Fix the flow YAML or pass a valid --flow/--flow-yaml before rerunning CI.',
  },
  WRONG_ARCH: {
    bucket: 'environment',
    severity: 'high',
    retrySafe: true,
    summary: 'App architecture does not match the target device',
    recovery:
      'Use an app artifact built for this target. For iOS simulator, provide a simulator-SDK .app; for Android, use a device/emulator whose ABI matches the APK.',
  },
  INSTALL_FAILED: {
    bucket: 'environment',
    severity: 'high',
    retrySafe: true,
    summary: 'App install failed',
    recovery: 'Check the surfaced reason (storage, signature mismatch, min-SDK, corrupt artifact) and fix it.',
  },
  BUNDLE_ID_NOT_FOUND: {
    bucket: 'environment',
    severity: 'high',
    retrySafe: true,
    summary: 'Bundle identifier was not found on the device',
    recovery: 'Confirm the app is installed for this simulator/device and that the configured bundle id is correct.',
  },
  SIMULATOR_RUNTIME_MISSING: {
    bucket: 'environment',
    severity: 'high',
    retrySafe: true,
    summary: 'No usable iOS simulator runtime/device is installed',
    recovery: 'Install an iOS simulator runtime in Xcode, create an iPhone simulator, then retry qa_ios list/boot.',
  },
  SIMULATOR_BOOT_FAILED: {
    bucket: 'environment',
    severity: 'high',
    retrySafe: true,
    summary: 'iOS simulator failed to boot',
    recovery: 'Retry boot, free host resources, erase the simulator if policy allows it, or choose another simulator runtime.',
  },
  SIMULATOR_BOOT_TIMEOUT: {
    bucket: 'environment',
    severity: 'high',
    retrySafe: true,
    summary: 'iOS simulator boot timed out',
    recovery: 'Check Simulator/Xcode health, free host resources, or boot a known-good simulator before retrying.',
  },
  EMULATOR_BOOT_FAILED: {
    bucket: 'environment',
    severity: 'high',
    retrySafe: true,
    summary: 'Emulator failed to boot',
    recovery: 'Retry boot, free resources, or pick a different AVD (qa_doctor).',
  },
  DEVICE_NOT_READY: {
    bucket: 'environment',
    severity: 'high',
    retrySafe: true,
    summary: 'Device exists but is not ready for automation',
    recovery: 'Wait for the device to finish booting/unlocking, then rerun the preflight or select a ready device explicitly.',
  },
  DEVICE_UNRESPONSIVE: {
    bucket: 'environment',
    severity: 'high',
    retrySafe: true,
    summary: 'The Android device did not answer adb in time (a stalled or overloaded emulator)',
    recovery:
      'An adb input or UI dump timed out, so an input may have partly landed. Run qa_screenshot to see the screen; if the device stays slow, restart the app, or the emulator, and retry.',
  },
  MULTIPLE_DEVICES: {
    bucket: 'environment',
    severity: 'medium',
    retrySafe: true,
    summary: 'More than one device is online',
    recovery: 'Pass `device` (one of the listed candidates) or set SWIPIUM_DEVICE so the target is unambiguous.',
  },
  DEVICE_PINNED: {
    bucket: 'environment',
    severity: 'medium',
    retrySafe: false,
    summary: 'The requested device is not the device the operator pinned (SWIPIUM_DEVICE)',
    recovery: 'Omit device (the pinned device is used), or have the operator change SWIPIUM_DEVICE in the MCP server env.',
  },
  DEV_SERVER_DOWN: {
    bucket: 'environment',
    severity: 'high',
    retrySafe: true,
    summary: 'Dev/bundler server not reachable',
    recovery: 'Start the dev server so a debug build can fetch its bundle.',
  },
  NETWORK_SERVICE_UNAVAILABLE: {
    bucket: 'environment',
    severity: 'high',
    retrySafe: true,
    summary: 'Required network service is unavailable',
    recovery: 'Start the required service, fix the URL, or remove it from ci.requiredServices before rerunning CI.',
  },
  NETWORK_OFFLINE: {
    bucket: 'environment',
    severity: 'medium',
    retrySafe: true,
    summary: 'Device is offline',
    recovery: 'Restore connectivity before network-dependent flows.',
  },
  WRONG_FOREGROUND: {
    bucket: 'environment',
    severity: 'medium',
    retrySafe: true,
    summary: 'A different app is in the foreground',
    recovery: 'Relaunch the app under test with qa_prepare_target.',
  },
  WDA_UNREACHABLE: {
    bucket: 'environment',
    severity: 'high',
    retrySafe: true,
    summary: 'WebDriverAgent is unreachable or did not return UI source',
    recovery:
      'Not running: set it up with qa_wda setup (pass sessionId and device), then qa_wda attach. Running but not answering: restart WDA ' +
      '(qa_wda stop, then setup and attach). Not installed: `npm install -g appium && appium driver install xcuitest`.',
  },
  WDA_BUILD_FAILED: {
    bucket: 'environment',
    severity: 'high',
    retrySafe: true,
    summary: 'WebDriverAgent build failed',
    recovery: 'Open the WDA build log artifact, fix the Xcode build error, then retry qa_wda build.',
  },
  WDA_SIGNING_FAILED: {
    bucket: 'environment',
    severity: 'high',
    retrySafe: false,
    summary: 'WebDriverAgent signing/provisioning failed',
    recovery: 'Configure a valid development team, certificate, provisioning profile, and trusted device before retrying WDA build.',
  },
  WDA_START_FAILED: {
    bucket: 'environment',
    severity: 'high',
    retrySafe: true,
    summary: 'WebDriverAgent did not start',
    recovery: 'Check qa_wda logs/status, confirm the target device is booted/trusted, and restart WDA.',
  },
  WDA_SESSION_FAILED: {
    bucket: 'environment',
    severity: 'high',
    retrySafe: true,
    summary: 'WebDriverAgent session creation failed',
    recovery: 'Confirm WDA is paired with the intended device and that the app bundle id is installed, then retry attach.',
  },
  WDA_SOURCE_SLOW: {
    bucket: 'mcp_limitation',
    severity: 'medium',
    retrySafe: true,
    summary: 'WDA page-source retrieval is slow',
    recovery: 'Tune snapshot depth/attributes, avoid XPath, and reduce large accessibility hierarchies where possible.',
  },
  WDA_APP_NOT_IDLE: {
    bucket: 'mcp_limitation',
    severity: 'medium',
    retrySafe: true,
    summary: 'WDA/XCTest is waiting for app idle',
    recovery: 'Reduce animations, fix main-thread work, or add app-side idling hooks so XCTest can interact reliably.',
  },
  WDA_HIERARCHY_TOO_LARGE: {
    bucket: 'mcp_limitation',
    severity: 'medium',
    retrySafe: true,
    summary: 'WDA accessibility hierarchy is too large or deep',
    recovery: 'Limit snapshot depth/children and simplify accessibility trees on complex screens.',
  },
  WDA_XPATH_REFUSED: {
    bucket: 'mcp_limitation',
    severity: 'medium',
    retrySafe: false,
    summary: 'XPath locator refused for WDA reliability',
    recovery: 'Use accessibility id, predicate string, or class chain; Swipium does not generate XPath for iOS.',
  },
  WDA_MAIN_THREAD_BUSY: {
    bucket: 'app_bug',
    severity: 'medium',
    retrySafe: true,
    summary: 'App main thread appears busy during WDA automation',
    recovery: 'Profile main-thread work, loading states, and animations; WDA tuning cannot fully fix app-side non-idleness.',
  },
  WDA_PORT_CONFLICT: {
    bucket: 'environment',
    severity: 'medium',
    retrySafe: true,
    summary: 'WebDriverAgent port is already in use or points at the wrong server',
    recovery: 'Stop the stale process or choose a different WDA port, then verify /status before attaching.',
  },
  STALE_WDA_DEVICE: {
    bucket: 'environment',
    severity: 'high',
    retrySafe: false,
    summary: 'WDA appears bound to a different device than the session target',
    recovery: 'Stop the stale WDA process or start a new session for the intended UDID; do not reuse ambiguous device mappings.',
  },
  PERMISSION_DIALOG: {
    bucket: 'environment',
    severity: 'medium',
    retrySafe: false,
    summary: 'Runtime permission dialog is visible',
    recovery: 'Handle the permission prompt deliberately, or pre-grant permissions only when policy allows it.',
  },
  NATIVE_ALERT: {
    bucket: 'environment',
    severity: 'medium',
    retrySafe: false,
    summary: 'Native alert is visible',
    recovery: 'Inspect/dismiss the alert intentionally before continuing the flow.',
  },
  SEED_FAILED: {
    bucket: 'environment',
    severity: 'medium',
    retrySafe: true,
    summary: 'Seeding a precondition failed (setup, not an app bug)',
    recovery: 'Fix the fixture seed (deep link/script/api) and re-run the flow; this is a setup failure, not an app defect.',
  },
  ARTIFACT_PATH_UNWRITABLE: {
    bucket: 'environment',
    severity: 'high',
    retrySafe: true,
    summary: 'Artifact or report output path is not writable',
    recovery: 'Create the output directory, fix permissions, or point --json/--report/--junit/--artifacts-dir at a writable location.',
  },
  REPORT_UPLOAD_SKIPPED: {
    bucket: 'environment',
    severity: 'medium',
    retrySafe: true,
    summary: 'CI report upload or publication was skipped',
    recovery: 'Use if: always()/equivalent artifact upload steps and upload the full Swipium run directory even when tests fail.',
  },
  SECRET_IN_GENERATED_OUTPUT: {
    bucket: 'unsafe_refused',
    severity: 'high',
    retrySafe: false,
    owner: 'swipium',
    summary: 'Generated test asset would contain a registered secret value in plaintext; nothing was written',
    recovery:
      'Report this as a Swipium bug (the recorded step should have become a ${VAR}); meanwhile re-record the credential step through a secure field or provide it via qa_continue_from_blocker so it is recorded as a variable.',
  },
  SECRET_ARTIFACT_IN_EVIDENCE: {
    bucket: 'unsafe_refused',
    severity: 'high',
    retrySafe: false,
    owner: 'user',
    summary: 'Certification evidence references a secret-bearing artifact',
    recovery: 'Remove .env/private-key/provisioning/service-account files from evidence and replace them with redacted derived proof.',
  },
  VISUAL_MASKING_STATUS_MISSING: {
    bucket: 'mcp_limitation',
    severity: 'medium',
    retrySafe: false,
    owner: 'user',
    summary: 'Visual/OCR/AI evidence does not declare screenshot masking status',
    recovery:
      'Record lane.privacy.screenshotMasking or manifest.privacy.screenshotMasking before using visual/OCR/AI evidence for certification.',
  },
  EVIDENCE_RETENTION_UNDECLARED: {
    bucket: 'mcp_limitation',
    severity: 'low',
    retrySafe: true,
    owner: 'user',
    summary: 'Evidence bundle has no artifact retention policy',
    recovery:
      'Declare artifact retention in the CI manifest or .swipium config so reviewers know how long screenshots/logs/reports are kept.',
  },

  AUTH_GATE: {
    bucket: 'missing_data',
    severity: 'medium',
    retrySafe: false,
    summary: 'Login required, no usable credentials',
    recovery: 'Provide a test account (a fixture with a testAccount, plus SWIPIUM_TEST_EMAIL/SWIPIUM_TEST_PASSWORD).',
  },
  MISSING_FIXTURE: {
    bucket: 'missing_data',
    severity: 'medium',
    retrySafe: false,
    summary: 'A required precondition/fixture is absent',
    recovery: 'Create the declared required state, or run a setup step, then re-run.',
  },
  MISSING_SECRET: {
    bucket: 'missing_data',
    severity: 'medium',
    retrySafe: false,
    summary: 'Required secret or flow variable is missing',
    recovery:
      'Provide the variable as an environment variable of the Swipium server/CI job (e.g. SWIPIUM_TEST_PASSWORD), or answer the needs_input question via qa_continue_from_blocker; never inline secrets in flows.',
  },

  OCR_NOT_CONFIGURED: {
    bucket: 'environment',
    severity: 'low',
    retrySafe: false,
    owner: 'user',
    summary: 'No local OCR provider is configured (none is bundled)',
    recovery:
      'Set ocrCommand in .swipium/config.json (argv array with an {image} placeholder) or SWIPIUM_OCR_CMD; the command must print JSON regions [{text, confidence 0..1, bbox:{x,y,width,height} in screenshot px}]. Or use qa_visual mode:"find_image".',
  },
  OCR_PROVIDER_FAILED: {
    bucket: 'environment',
    severity: 'medium',
    retrySafe: false,
    owner: 'user',
    summary: 'The configured OCR/visual-mask provider exited non-zero or timed out (its result was not trusted as "text not found")',
    recovery:
      'Read the returned exitCode + stderr, run the provider standalone from the project root on a PNG, and fix it (missing tesseract, bad script path, Python error). Relative argv paths resolve against the project root.',
  },
  FLOW_NOT_FOUND: {
    bucket: 'environment',
    severity: 'low',
    retrySafe: true,
    owner: 'user',
    summary: 'The named flow file does not exist under the resolved project root',
    recovery:
      'Pass an existing flow name (.swipium/flows/<name>.yaml) or path, inline flowYaml, or projectRoot / sessionId so the flow can be resolved (SWIPIUM_PROJECT_ROOT also works).',
  },
  VISUAL_ONLY_SCREEN: {
    bucket: 'mcp_limitation',
    severity: 'low',
    retrySafe: false,
    summary: 'Screen has no usable UI tree (canvas/map/webview)',
    recovery: 'Use qa_screenshot, coordinate taps, and qa_visual mode:"assert".',
  },
  VISUAL_LOCATOR_DRIFT: {
    bucket: 'mcp_limitation',
    severity: 'medium',
    retrySafe: true,
    summary: 'Visual/OCR locator drifted',
    recovery: 'Refresh the screenshot crop/OCR confidence and add a fallback structured locator where the UI tree exposes one.',
  },
  SNAPSHOT_FAILED: {
    bucket: 'mcp_limitation',
    severity: 'low',
    retrySafe: true,
    summary: 'Could not capture the UI tree',
    recovery: 'Retry; after repeated failures Swipium switches to visual-fallback.',
  },
  SNAPSHOT_TOO_DEEP: {
    bucket: 'mcp_limitation',
    severity: 'medium',
    retrySafe: true,
    summary: 'UI snapshot was too deep or slow to retrieve reliably',
    recovery: 'Narrow the screen state, reduce UI complexity, or use visual assertions for this screen.',
  },
  UI_IDLE_TIMEOUT: {
    bucket: 'mcp_limitation',
    severity: 'medium',
    retrySafe: true,
    summary: 'UI did not become idle before timeout',
    recovery: 'Wait for animations/network work to settle or add a targeted wait before interacting.',
  },
  STALE_REF: {
    bucket: 'mcp_limitation',
    severity: 'low',
    retrySafe: true,
    summary: 'Element ref is stale (screen changed)',
    recovery: 'Re-run qa_snapshot to refresh refs, then retry.',
  },
  INVALID_SELECTOR: {
    bucket: 'mcp_limitation',
    severity: 'low',
    retrySafe: true,
    summary: 'Selector syntax or strategy is invalid',
    recovery: 'Fix the selector syntax/strategy; for iOS WDA use accessibility id, name, predicate string, or class chain.',
  },
  AMBIGUOUS_SELECTOR: {
    bucket: 'mcp_limitation',
    severity: 'medium',
    retrySafe: false,
    summary: 'Selector matched more than one element',
    recovery:
      'Add a more precise locator with class/text/bounds hints or a unique testID/accessibility identifier; Swipium will not fall back to coordinates silently.',
  },
  ELEMENT_NOT_FOUND: {
    bucket: 'mcp_limitation',
    severity: 'low',
    retrySafe: true,
    summary: 'Target element not found',
    recovery: 'Re-snapshot and check the selector; the element may be off-screen (scroll) or renamed (UI change).',
  },
  ELEMENT_NOT_HITTABLE: {
    bucket: 'mcp_limitation',
    severity: 'medium',
    retrySafe: true,
    summary: 'Element exists but is not hittable',
    recovery: 'Inspect for overlays, disabled state, off-screen bounds, or use scroll/clear overlay before retrying.',
  },
  KEYBOARD_OBSTRUCTION: {
    bucket: 'mcp_limitation',
    severity: 'low',
    retrySafe: true,
    summary: 'Keyboard is covering the target',
    recovery:
      'qa_act already tried hiding the keyboard, so it could not be hidden or the target is still covered. Submit (press enter), scroll the target above the keyboard, or qa_clear_overlay hide_keyboard, then retry.',
  },
  KEYBOARD_NOT_DISMISSIBLE: {
    bucket: 'mcp_limitation',
    severity: 'low',
    retrySafe: false,
    summary: 'The soft keyboard is up and the backend could not dismiss it',
    recovery:
      'The app offers no generic dismiss (e.g. WDA "Did not know how to dismiss the keyboard"): submit with qa_act press key:"enter", tap outside the field (qa_clear_overlay strategy:"tap_outside") or the app\'s own Done button, then retry.',
  },
  TEXT_INPUT_UNSUPPORTED: {
    bucket: 'mcp_limitation',
    severity: 'medium',
    retrySafe: false,
    summary: 'Backend cannot safely type this text value',
    recovery: 'Use ASCII-safe fixture data, configure a Unicode-safe backend, or tune WDA/Appium typing settings before replay.',
  },
  TEXT_INPUT_MISMATCH: {
    bucket: 'mcp_limitation',
    severity: 'medium',
    retrySafe: true,
    summary: 'The field does not read back the text that was typed',
    recovery:
      'The field holds other text (reordered, characters dropped, or old text not cleared). Re-snapshot, then retry the whole value in replace mode; never repeat a failed append (it types the landed part twice). For long text, type it in shorter parts. A max length or input mask that only cuts or reformats the text gives a warning, not this code.',
  },
  WEBVIEW_UNAVAILABLE: {
    bucket: 'mcp_limitation',
    severity: 'medium',
    retrySafe: true,
    summary: 'WebView context or content is unavailable to native automation',
    recovery: 'Use visual assertions, add accessibility identifiers around the web content, or wait for the WebView to finish loading.',
  },
  ANIMATION_IDLE_BLOCKED: {
    bucket: 'mcp_limitation',
    severity: 'medium',
    retrySafe: true,
    summary: 'Animation prevented UI idle',
    recovery: 'Wait for the animation to finish or disable/reduce animations in the test environment.',
  },
  NO_CHANGE_LOOP: {
    bucket: 'mcp_limitation',
    severity: 'medium',
    retrySafe: false,
    summary: 'Repeated actions changed nothing',
    recovery: 'Likely wrong coordinates, a disabled control, an overlay, or an auth wall. Stop and inspect.',
  },
  OVERLAY_OBSTRUCTION: {
    bucket: 'mcp_limitation',
    severity: 'low',
    retrySafe: true,
    summary: 'An overlay is covering the target',
    recovery: 'Clear it with qa_clear_overlay (keyboard/dialog/banner), then retry.',
  },
  STALE_CLIENT: {
    bucket: 'mcp_limitation',
    severity: 'medium',
    retrySafe: true,
    summary: 'MCP client is running an old server build',
    recovery: 'Restart the client so it reloads the current Swipium build.',
  },
  BACKEND_UNSUPPORTED: {
    bucket: 'mcp_limitation',
    severity: 'low',
    retrySafe: false,
    summary: 'Operation not supported by the current backend',
    recovery:
      'For structured iOS tap/type/snapshot, start WebDriverAgent with qa_wda setup, then qa_wda attach. Without WDA, use qa_visual mode:"assert" and qa_ios lifecycle/deep links.',
  },

  BUNDLE_LOSS_REFUSED: {
    bucket: 'unsafe_refused',
    severity: 'low',
    retrySafe: false,
    summary: 'Refused a clear/reset that would wipe a debug bundle',
    recovery: 'Expected guardrail. Use a release build for clean-state tests, or run destructive steps last.',
  },
  DESTRUCTIVE_REFUSED: {
    bucket: 'unsafe_refused',
    severity: 'low',
    retrySafe: false,
    summary: 'Refused a destructive action pending consent',
    recovery: 'Expected guardrail. Approve the consent prompt only if you intend the side effect.',
  },
  GIT_SCOPE_FORBIDDEN: {
    bucket: 'unsafe_refused',
    severity: 'low',
    retrySafe: false,
    owner: 'user',
    summary: 'Git command refused because Git is outside Swipium scope',
    recovery: 'Run Git operations yourself outside Swipium; configure QA seed/provider commands to use non-Git executables.',
  },
  UNSAFE_ACTION_REFUSED: {
    bucket: 'unsafe_refused',
    severity: 'low',
    retrySafe: false,
    owner: 'user',
    summary: 'Refused an unsafe action (purchase/delete/send) during exploration',
    recovery: 'Expected guardrail. Explicitly allow this action class (e.g. allowDestructive) only if you intend its side effect.',
  },
  CONSENT_DECLINED: {
    bucket: 'unsafe_refused',
    severity: 'low',
    retrySafe: false,
    owner: 'user',
    summary: 'The user declined a consent prompt (MCP elicitation); nothing ran',
    recovery:
      'Expected guardrail. Do not retry; ask the user before attempting the action again. If the prompt was answered automatically (headless client, likelyAutomatic: true), the result names the operator setting that can pre-approve it.',
  },
  CONSENT_CANCELLED: {
    bucket: 'unsafe_refused',
    severity: 'low',
    retrySafe: true,
    owner: 'user',
    summary: 'A consent prompt was dismissed, timed out, or failed. Treated as a refusal; nothing ran',
    recovery:
      'Re-call the tool (without consentId) to show the user a fresh consent prompt. If the prompt was answered automatically (headless client, likelyAutomatic: true), do not loop; the result names the operator setting that can pre-approve it.',
  },
  CANCELLED: {
    // Not a failure: the MCP request was aborted or the job cancelled. Never recorded as a tool
    // error, snapshot failure, finding or health verdict (lib/abortScope.ts isAbortError).
    bucket: 'unsafe_refused',
    severity: 'low',
    retrySafe: true,
    owner: 'user',
    summary: 'The call or job was cancelled before it finished. Not a failure; nothing was recorded against the app or the tool',
    recovery: 'Re-run the call if you still need its result.',
  },
  CONSENT_REFUSED: {
    bucket: 'unsafe_refused',
    severity: 'low',
    retrySafe: false,
    owner: 'user',
    summary: 'SWIPIUM_REQUIRE_ELICITATION=1 refused a consent-gated action because the client cannot elicit',
    recovery: 'Connect with an MCP client that supports elicitation, or unset SWIPIUM_REQUIRE_ELICITATION.',
  },
  VISUAL_PATH_REFUSED: {
    bucket: 'unsafe_refused',
    severity: 'medium',
    retrySafe: false,
    summary: 'Visual baseline name or template path escapes the allowed directory',
    recovery:
      'Use a plain baseline name matching [A-Za-z0-9._-]{1,64} (no leading dot) and a find_image template inside the project root or a swipium:// artifact URI from this session.',
  },
  SENSITIVE_MODE_REFUSED: {
    bucket: 'unsafe_refused',
    severity: 'low',
    retrySafe: false,
    owner: 'user',
    summary: 'Pixel/video/log capture refused because the session was started in sensitive mode',
    recovery:
      'Expected guardrail: rely on structured snapshot + health (no screen contents), or start a non-sensitive session (omit sensitive:true) to capture pixels/logs.',
  },
  CAPTURE_WITHHELD_SECURE: {
    bucket: 'unsafe_refused',
    severity: 'low',
    retrySafe: false,
    summary: 'Screen capture withheld because a secure field (password/OTP) is on screen',
    recovery:
      'Expected guardrail (pixels cannot be redacted): capture a non-sensitive screen, or pass force:true only if the artifact may contain the secret.',
  },
  PHYSICAL_DEVICE_UNSUPPORTED: {
    bucket: 'unsafe_refused',
    severity: 'low',
    retrySafe: false,
    owner: 'user',
    summary: 'A physical device is visible but Swipium is simulator/emulator-only by policy',
    recovery:
      'Expected scope guardrail (THREAT_MODEL.md non-goals, docs/physical-devices.md): real devices carry real user data. Test on an emulator/simulator, or unplug the device if it was selected by accident.',
  },

  // --- project detection ---
  NOT_MOBILE_PROJECT: {
    bucket: 'environment',
    severity: 'high',
    retrySafe: true,
    owner: 'user',
    summary: 'No supported mobile project found at the resolved root',
    recovery: 'Pass an explicit projectRoot that contains an Expo/RN/native-Android/native-iOS/Flutter app, or run from inside one.',
  },
  MONOREPO_TARGET_AMBIGUOUS: {
    bucket: 'environment',
    severity: 'medium',
    retrySafe: true,
    owner: 'user',
    summary: 'Monorepo has multiple app targets, none chosen',
    recovery: 'Specify which app/package to test (projectRoot or target) so Swipium does not guess.',
  },
  PROJECT_ROOT_EMPTY: {
    bucket: 'environment',
    severity: 'high',
    retrySafe: true,
    owner: 'user',
    summary: 'Project root is empty',
    recovery: 'Run inside a project directory or pass projectRoot to a real app.',
  },
  PROJECT_ROOT_UNRESOLVED: {
    bucket: 'environment',
    severity: 'high',
    retrySafe: true,
    owner: 'user',
    summary: 'Could not resolve a project root (no projectRoot arg, MCP roots, SWIPIUM_PROJECT_ROOT, or usable cwd)',
    recovery: 'Pass projectRoot="/absolute/path/to/app", or set SWIPIUM_PROJECT_ROOT in the MCP server env.',
  },
  UNSUPPORTED_FRAMEWORK: {
    bucket: 'environment',
    severity: 'high',
    retrySafe: false,
    owner: 'user',
    summary: 'Project framework is not supported',
    recovery: 'Swipium supports Expo, bare React Native, native Android, native iOS, and Flutter. File a request for other frameworks.',
  },

  // --- artifact resolution / install ---
  NO_BUILD_ARTIFACT: {
    bucket: 'environment',
    severity: 'high',
    retrySafe: true,
    owner: 'swipium',
    selfFixable: true,
    summary: 'No installable build artifact (APK/AAB/IPA/.app) found',
    recovery: 'Build from source, pass an explicit artifact path, or drop a build under the project.',
  },
  MULTIPLE_ARTIFACTS_AMBIGUOUS: {
    bucket: 'environment',
    severity: 'medium',
    retrySafe: true,
    owner: 'user',
    summary: 'Multiple candidate artifacts found, none clearly newest/best',
    recovery: 'Pass an explicit artifact path, or accept the ranked top candidate Swipium proposes.',
  },
  ARTIFACT_OUTSIDE_ROOT_REQUIRES_APPROVAL: {
    bucket: 'environment',
    severity: 'medium',
    retrySafe: true,
    owner: 'user',
    summary: 'Best artifact is outside the project root',
    recovery: 'Re-run with allowOutsideRoot:true to use an artifact from a download/DerivedData path outside the project.',
  },
  BUNDLETOOL_MISSING: {
    bucket: 'environment',
    severity: 'high',
    retrySafe: true,
    owner: 'environment',
    summary: 'bundletool is required but not installed',
    recovery: 'Install bundletool (brew install bundletool), set $BUNDLETOOL_JAR, or build an installable APK directly.',
  },
  AAB_NEEDS_BUNDLETOOL: {
    bucket: 'environment',
    severity: 'high',
    retrySafe: true,
    owner: 'environment',
    summary: 'Only a .aab exists and bundletool is not installed',
    recovery:
      'Install bundletool (brew install bundletool) so Swipium can build an installable universal APK set, or build an APK directly.',
  },
  AAB_BUILD_APKS_FAILED: {
    bucket: 'environment',
    severity: 'high',
    retrySafe: true,
    owner: 'environment',
    summary: 'bundletool build-apks failed for the .aab',
    recovery: 'Open the bundletool log, confirm the keystore/signing config, and retry; or build a universal APK directly.',
  },
  AAB_DEVICE_SPEC_FAILED: {
    bucket: 'environment',
    severity: 'high',
    retrySafe: true,
    owner: 'environment',
    summary: 'bundletool could not build a device-specific APK set for the connected device',
    recovery: 'Confirm the device is online (adb), retry the connected-device build, or fall back to a universal APK set.',
  },
  AAB_INSTALL_FAILED: {
    bucket: 'environment',
    severity: 'high',
    retrySafe: true,
    owner: 'environment',
    summary: 'bundletool install-apks failed',
    recovery: 'Confirm the device ABI/min-SDK match the generated APK set; check the install log and retry.',
  },
  APK_ARCH_INCOMPATIBLE: {
    bucket: 'environment',
    severity: 'high',
    retrySafe: true,
    owner: 'environment',
    summary: 'APK native ABIs do not match the target device',
    recovery: 'Use an APK built for the device ABI (or an emulator whose ABI matches), or build a universal APK.',
  },
  ANDROID_MIN_SDK_INCOMPATIBLE: {
    bucket: 'environment',
    severity: 'high',
    retrySafe: false,
    owner: 'environment',
    summary: "APK minSdkVersion is higher than the device's API level",
    recovery:
      'Install on a device/emulator whose API level meets the APK minSdk, or lower minSdkVersion in the build and rebuild. Retrying the same install will not help.',
  },
  ANDROID_SIGNATURE_CONFLICT: {
    bucket: 'environment',
    severity: 'high',
    retrySafe: false,
    owner: 'swipium',
    selfFixable: true,
    summary: 'Installed app was signed with a different key (signature conflict)',
    recovery:
      'Uninstall the existing app (adb uninstall <package>) then reinstall; the new build is signed with a different key. This wipes the app data on that device.',
  },
  ANDROID_SIGNING_FAILED: {
    bucket: 'environment',
    severity: 'high',
    retrySafe: true,
    owner: 'environment',
    summary: 'Android signing failed for the APK set',
    recovery: 'Provide a valid debug/release keystore, or let bundletool use the default debug keystore for emulator installs.',
  },
  IPA_INSTALL_UNSUPPORTED: {
    bucket: 'environment',
    severity: 'high',
    retrySafe: false,
    owner: 'environment',
    summary: 'Installing a .ipa is not supported in this environment',
    recovery: 'Use a simulator-SDK .app for the simulator, or install the .ipa on a real device via Apple tooling (Xcode/devicectl).',
  },
  IPA_NEEDS_REAL_DEVICE: {
    bucket: 'environment',
    severity: 'high',
    retrySafe: false,
    owner: 'user',
    summary: 'A .ipa targets a real device, not the simulator',
    recovery: "Build a simulator .app (xcodebuild -sdk iphonesimulator) and pass that instead; real devices are outside Swipium's scope.",
  },
  IPA_SIGNING_REQUIRED: {
    bucket: 'environment',
    severity: 'high',
    retrySafe: false,
    owner: 'user',
    summary: 'Installing this app on a real device requires signing',
    recovery: 'Configure a development team, certificate, and provisioning profile, then re-sign/rebuild the .ipa.',
  },
  IOS_APP_WRONG_ARCH: {
    bucket: 'environment',
    severity: 'high',
    retrySafe: true,
    owner: 'environment',
    summary: 'iOS .app was built for the wrong destination',
    recovery:
      'Rebuild for the simulator SDK (xcodebuild -sdk iphonesimulator) and pass that .app; device (iphoneos) builds cannot run on a simulator.',
  },
  IOS_SIMULATOR_APP_MISSING: {
    bucket: 'environment',
    severity: 'high',
    retrySafe: true,
    owner: 'swipium',
    selfFixable: true,
    summary: 'No simulator-compatible .app found',
    recovery: 'Build an iOS simulator app, or pass an explicit simulator .app path.',
  },

  // --- iOS real-device lane ---
  REAL_DEVICE_NOT_CONNECTED: {
    bucket: 'environment',
    severity: 'high',
    retrySafe: true,
    owner: 'user',
    summary: 'No eligible connected real iOS device for a real-device run',
    recovery: 'Connect an iPhone/iPad over USB, unlock it, trust this Mac, and enable Developer Mode, then retry.',
  },
  REAL_DEVICE_UDID_NOT_PROVISIONED: {
    bucket: 'environment',
    severity: 'high',
    retrySafe: false,
    owner: 'user',
    summary: "Target device UDID is not in the artifact's provisioning profile",
    recovery:
      'Add the device UDID to the provisioning profile (or use an automatic-signing development build) and re-sign the .ipa, then retry.',
  },
  REAL_DEVICE_BUNDLE_ID_MISMATCH: {
    bucket: 'environment',
    severity: 'high',
    retrySafe: false,
    owner: 'user',
    summary: 'Artifact bundle id does not match the provisioning profile / target',
    recovery: 'Sign the .ipa with a provisioning profile whose app id matches the bundle id under test, then retry.',
  },
  REAL_DEVICE_TEAM_MISMATCH: {
    bucket: 'environment',
    severity: 'high',
    retrySafe: false,
    owner: 'user',
    summary: 'Signing team does not match the provisioning profile team',
    recovery: 'Re-sign the .ipa so the codesign team identifier matches the provisioning profile team, then retry.',
  },

  // --- build-from-source ---
  BUILD_COMMAND_UNAVAILABLE: {
    bucket: 'environment',
    severity: 'high',
    retrySafe: true,
    owner: 'environment',
    summary: 'No build command is available for this framework/platform',
    recovery: 'Install the required toolchain (Gradle/Xcode/Flutter/Expo CLI) or provide a prebuilt artifact.',
  },
  BUILD_FAILED: {
    bucket: 'environment',
    severity: 'high',
    retrySafe: false,
    owner: 'app',
    selfFixable: false,
    summary: 'Build from source failed',
    recovery: 'Open the build log artifact, fix the compile/config error, then re-run the build. A build failure is NOT a test failure.',
  },
  BUILD_ARTIFACT_UNRESOLVED_AFTER_SUCCESS: {
    bucket: 'environment',
    severity: 'high',
    retrySafe: true,
    owner: 'swipium',
    selfFixable: true,
    summary: 'Build succeeded but Swipium could not resolve the produced app',
    recovery:
      'The build command succeeded. This is an artifact-resolution gap, not an app build failure. Pass an explicit artifact path, or for Expo iOS point Swipium at the .app under Xcode DerivedData.',
  },
  BUILD_TIMED_OUT: {
    bucket: 'environment',
    severity: 'high',
    retrySafe: true,
    owner: 'environment',
    summary: 'Build exceeded its time budget',
    recovery: 'Increase the build timeout, warm caches, or build once manually then re-run Swipium against the artifact.',
  },
  DEPENDENCY_INSTALL_REQUIRED: {
    bucket: 'environment',
    severity: 'medium',
    retrySafe: true,
    owner: 'environment',
    summary: 'Dependencies must be installed before building',
    recovery: 'Run the project install step (npm/yarn/pnpm install, pod install, flutter pub get), then re-run the build.',
  },
  EXPO_PREBUILD_REQUIRED: {
    bucket: 'environment',
    severity: 'medium',
    retrySafe: true,
    owner: 'swipium',
    selfFixable: true,
    summary: 'Expo project has no native android/ios directories',
    recovery: 'Run `npx expo prebuild` (or build with `npx expo run:*` which prebuilds) before a native build.',
  },
  GRADLE_FAILED: {
    bucket: 'environment',
    severity: 'high',
    retrySafe: false,
    owner: 'app',
    summary: 'Gradle build failed',
    recovery: 'Open the Gradle log artifact and fix the reported error (SDK/dependency/compile), then retry.',
  },
  XCODEBUILD_FAILED: {
    bucket: 'environment',
    severity: 'high',
    retrySafe: false,
    owner: 'app',
    summary: 'xcodebuild failed',
    recovery: 'Open the xcodebuild log artifact and fix the reported error (scheme/signing/compile), then retry.',
  },
  FLUTTER_BUILD_FAILED: {
    bucket: 'environment',
    severity: 'high',
    retrySafe: false,
    owner: 'app',
    summary: 'flutter build failed',
    recovery: 'Open the flutter build log artifact and fix the reported error, then retry.',
  },

  // --- runtime ---
  METRO_REQUIRED: {
    bucket: 'environment',
    severity: 'high',
    retrySafe: true,
    owner: 'swipium',
    selfFixable: true,
    summary: 'A debug RN/Expo build needs Metro running',
    recovery:
      'Start the bundler so the debug build can fetch its JS bundle: qa_metro {action:"start"} (consent-gated), then qa_wait {for:"metro_ready"}, then retry.',
  },
  METRO_FAILED: {
    bucket: 'environment',
    severity: 'high',
    retrySafe: true,
    owner: 'environment',
    summary: 'Metro/dev server failed to start or stay healthy',
    recovery: 'Check the Metro log artifact (port in use, dependency error), free the port, then restart.',
  },
  METRO_WRONG_PROJECT: {
    bucket: 'environment',
    severity: 'high',
    retrySafe: true,
    owner: 'environment',
    summary: "The Metro on the dev-server port serves another project's bundle",
    recovery:
      "Stop the other project's Metro (it is not Swipium's), or run that project elsewhere, then start this project's Metro and retry.",
  },
  DEVICE_BOOT_FAILED: {
    bucket: 'environment',
    severity: 'high',
    retrySafe: true,
    owner: 'swipium',
    selfFixable: true,
    summary: 'Emulator/simulator failed to boot',
    recovery: 'Retry boot, free host resources, or pick a different AVD/simulator runtime.',
  },
  APP_LAUNCH_FAILED: {
    bucket: 'environment',
    severity: 'high',
    retrySafe: true,
    owner: 'environment',
    summary: 'App was installed but failed to launch',
    recovery: 'Confirm the bundle/app id, check the device log for the launch error, and verify Metro (for debug builds) is reachable.',
  },

  // --- automation / durability ---
  MISSING_DURABLE_LOCATOR: {
    bucket: 'mcp_limitation',
    severity: 'medium',
    retrySafe: false,
    owner: 'app',
    summary: 'A UI element has no durable locator (no testID/accessibilityIdentifier/resource-id)',
    recovery:
      'Add an accessibilityIdentifier (iOS) / testID / resource-id to the element so automation is stable; coordinate fallback is brittle.',
  },
  COORDINATE_ONLY_FLOW: {
    bucket: 'mcp_limitation',
    severity: 'medium',
    retrySafe: false,
    owner: 'app',
    summary: 'Flow relies on coordinate taps (brittle)',
    recovery: 'Add testIDs/accessibility identifiers to the tapped elements, then regenerate the flow for durable selectors.',
  },
  VISUAL_ONLY_ASSERTION: {
    bucket: 'mcp_limitation',
    severity: 'low',
    retrySafe: false,
    owner: 'swipium',
    summary: 'Verification was visual-only, not structurally asserted',
    recovery: 'Treat as weaker evidence. Add structured assertions where the UI tree is available; keep the screenshot as evidence.',
  },
  AUTH_REQUIRED: {
    bucket: 'missing_data',
    severity: 'medium',
    retrySafe: false,
    owner: 'user',
    summary: 'Login required to reach this workflow',
    recovery:
      'Provide test credentials (SWIPIUM_TEST_EMAIL/SWIPIUM_TEST_PASSWORD in the server env, or via qa_continue_from_blocker), or accept pre-login-only coverage.',
  },
  MISSING_TEST_DATA: {
    bucket: 'missing_data',
    severity: 'medium',
    retrySafe: false,
    owner: 'user',
    summary: 'Required test data/fixture is missing',
    recovery: 'Seed or provide the required state (account, record, entitlement), then re-run; do not fake coverage.',
  },

  // --- tool-local codes ---
  ISSUE_LOG_TOO_VAGUE: {
    bucket: 'missing_data',
    severity: 'low',
    retrySafe: true,
    owner: 'user',
    summary: 'The issue title has no identifying words once ids/numbers are scrubbed, so it would merge with unrelated issues',
    recovery: 'Log it with a descriptive title (what broke, where), or pass a failureCode.',
  },
  ISSUE_NOT_FOUND: {
    bucket: 'missing_data',
    severity: 'low',
    retrySafe: true,
    owner: 'user',
    summary: 'No issue in the project ledger matches the given issueId/fingerprint',
    recovery: 'List issues with qa_issue_log mode:"history" and pass an existing issueId.',
  },
  ISSUE_STATE_INVALID: {
    bucket: 'unsafe_refused',
    severity: 'low',
    retrySafe: false,
    owner: 'user',
    summary: "The requested lifecycle transition is not allowed from the issue's current state",
    recovery:
      'mark_fixed only applies to an active issue, verify_fixed only to a fixed one, unsuppress only to a suppressed one. Check the state with mode:"history".',
  },
  ISSUE_EVIDENCE_REQUIRED: {
    bucket: 'missing_data',
    severity: 'low',
    retrySafe: true,
    owner: 'user',
    summary: 'verify_fixed needs evidence from the current run',
    recovery: 'Pass a reportUri, testCaseId, auditCheckId, or evidenceUris from the run that proves the fix.',
  },
  NO_APP_MAP: {
    bucket: 'missing_data',
    severity: 'low',
    retrySafe: true,
    owner: 'swipium',
    selfFixable: true,
    summary: 'No app knowledge map exists for this project yet',
    recovery: 'Build it with qa_app_map_build (qa_test_this and qa_explore also update it).',
  },
  NO_RECORDED_ACTIONS: {
    bucket: 'missing_data',
    severity: 'low',
    retrySafe: true,
    owner: 'swipium',
    summary: 'The session has no recorded actions to generate assets from',
    recovery: 'Drive the app first (qa_smoke / qa_explore / qa_act), or let qa_generate target:"appium" bootstrap from projectRoot.',
  },
  NOT_TESTED: {
    bucket: 'environment',
    severity: 'high',
    retrySafe: true,
    owner: 'user',
    summary: 'The run never reached or exercised the app, so nothing was tested (not a pass)',
    recovery:
      'Fix what stopped the run (see the report next action: build, Metro, device, setup), then re-run qa_test_this. A report with no evidence never gates as SHIP.',
  },
  REQUIRED_FLOW_NOT_PASSED: {
    bucket: 'app_bug',
    severity: 'high',
    retrySafe: true,
    owner: 'app',
    summary: 'A required flow (login, first run) ran but did not reach a pass, for example a login button that does nothing',
    recovery:
      'Open the evidence and do the same step by hand: if it is stuck there too, fix the app; if it works, check the network, backend and test account of this device. To only warn, put "required_flow_not_passed" in warnOn and keep a non-empty blockOn in .swipium/policy.json.',
  },
  BUDGET_EXHAUSTED: {
    bucket: 'mcp_limitation',
    severity: 'medium',
    retrySafe: false,
    owner: 'user',
    summary: 'The session budget (screenshots, actions, minutes or no-change actions) is used up; the call did nothing',
    recovery:
      'Call qa_report to summarize, or start a new session with a larger budget (qa_start_session { budget: { maxScreenshots, maxActions, maxMinutes } }) and pass its sessionId.',
  },
  UNEMITTABLE_STEP: {
    bucket: 'mcp_limitation',
    severity: 'medium',
    retrySafe: false,
    summary: 'A recorded step cannot be emitted as Appium code (no selector or gesture the target language can express)',
    recovery: 'Re-record the step with a durable selector (testID / accessibilityIdentifier), or remove it before generating.',
  },
  INVALID_ARGUMENT: {
    bucket: 'unsafe_refused',
    severity: 'low',
    retrySafe: true,
    owner: 'user',
    summary: 'A tool argument is malformed (e.g. a timestamp that does not parse)',
    recovery: 'Fix the argument as described in the error and re-call the tool.',
  },

  UNKNOWN: {
    bucket: 'mcp_limitation',
    severity: 'low',
    retrySafe: true,
    summary: 'Unclassified failure',
    recovery: 'Inspect the message; consider filing it so the taxonomy can cover it.',
  },
};

/** Default owner derived from the failure bucket, unless the entry sets one explicitly. */
const OWNER_BY_BUCKET: Record<FailureBucket, FailureOwner> = {
  app_bug: 'app',
  environment: 'environment',
  missing_data: 'user',
  mcp_limitation: 'swipium',
  unsafe_refused: 'user',
};

/** Likely owner of a failure code's fix. */
export function failureOwner(code: FailureCode): FailureOwner {
  const info = FAILURES[code];
  return info.owner ?? OWNER_BY_BUCKET[info.bucket];
}

/** Whether Swipium can plausibly fix this itself. */
export function isSelfFixable(code: FailureCode): boolean {
  return FAILURES[code].selfFixable ?? false;
}

/** Map a deterministic health finding kind (oracle) to a failure code. */
export function failureForFindingKind(kind: string): FailureCode {
  switch (kind) {
    case 'native_crash':
      return 'NATIVE_CRASH';
    case 'anr':
      return 'ANR';
    case 'wrong_foreground_app':
      return 'WRONG_FOREGROUND';
    case 'wda_unreachable':
      return 'WDA_UNREACHABLE';
    case 'permission_dialog':
      return 'PERMISSION_DIALOG';
    case 'native_alert':
      return 'NATIVE_ALERT';
    case 'rn_redbox':
      return 'REDBOX';
    case 'expo_dev_launcher':
      return 'METRO_REQUIRED';
    case 'rn_logbox_error':
      return 'LOGBOX';
    case 'app_error_boundary':
      return 'ERROR_BOUNDARY';
    case 'webview_error':
      return 'ERROR_BOUNDARY';
    case 'unknown_error_surface':
      return 'BACKEND_ERROR';
    default:
      return 'UNKNOWN';
  }
}

/** Map a qa_note category to a bucket (for outcomes recorded by the agent). */
/** The note smoke attaches to a Swipium-generated flow that failed on a locator step.
 *  Such a fail (category 'other') is automation drift, not an app defect: reports must not count
 *  it as an app failure. */
export const AUTOMATION_DRIFT_NOTE =
  'generated-flow locator or starting-state drift (automation), not proof of an app defect; repair with qa_flow_repair';

/** A failed note that is automation drift (see AUTOMATION_DRIFT_NOTE), not an app-owned failure. */
export function isAutomationDriftNote(n: { outcome?: string; category?: string; reason?: string }): boolean {
  return n.outcome === 'fail' && n.category === 'other' && !!n.reason?.includes(AUTOMATION_DRIFT_NOTE);
}

export function bucketForNoteCategory(category?: string, outcome?: string): FailureBucket {
  switch (category) {
    case 'other':
      // A blocked "other" note is a setup / precondition gap (Metro not serving, a refused
      // consent, a blank launch), not a Swipium limitation.
      return outcome === 'blocked' ? 'environment' : 'mcp_limitation';
    case 'app_bug':
      return 'app_bug';
    case 'missing_test_data':
      return 'missing_data';
    case 'destructive_refused':
      return 'unsafe_refused';
    case 'mcp_limitation':
      return 'mcp_limitation';
    default:
      return 'mcp_limitation';
  }
}

export const ALL_BUCKETS: FailureBucket[] = ['app_bug', 'environment', 'missing_data', 'mcp_limitation', 'unsafe_refused'];

// qaFail lives here (not in result.ts) so the taxonomy is the single source of a failure's
// retry-safety + recovery. Tools emit `qaFail('CODE')` and inherit the registry defaults.
import type { CallToolResult } from '@modelcontextprotocol/server';
import { qaError } from '../lib/result.js';

export function qaFail(
  code: FailureCode,
  opts: { what?: string; changedState?: boolean; nextSteps?: string[]; extra?: Record<string, unknown> } = {},
): CallToolResult {
  const info = FAILURES[code];
  return qaError(
    {
      what: opts.what ?? info.summary,
      changedState: opts.changedState ?? false,
      retrySafe: info.retrySafe,
      nextSteps: opts.nextSteps ?? [info.recovery],
      failureCode: code,
    },
    // owner + bucket + canSwipiumFix travel with every typed failure so an agent
    // can route the blocker (app dev vs environment vs user input) without a second lookup.
    { bucket: info.bucket, owner: failureOwner(code), canSwipiumFix: isSelfFixable(code), ...(opts.extra ?? {}) },
  );
}
