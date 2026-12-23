# Seeded login app

A tiny Android app (login, home, details) with one bug chosen at build time. It is what the verdict
tests are about: a login that does nothing must never end as SHIP. The unit tests use a fake with the
same screens (`test/helpers/seededApp.ts`), so this app is only needed to check a real device.

```bash
./build.sh dead /tmp/seeded      # prints the APK path; needs the Android SDK and a JDK
```

| Variant | What it does |
| --- | --- |
| `healthy` | Logs in and shows "Inbox" |
| `welcome` | Logs in and shows "Welcome back" |
| `slow` | The login takes 6 s |
| `dead` | The login button does nothing |
| `spinner` | The login never answers |
| `crash-launch` | Crashes at launch |
| `crash-details` | Crashes when "Details" is opened |

Account: `qa@example.com` / `Passw0rd-XYZ` (pass them as `SWIPIUM_TEST_EMAIL` and
`SWIPIUM_TEST_PASSWORD`). Clear the app data between runs. Every variant has the same package name,
and each build signs with a new throwaway key, so uninstall one before you install the next:
`adb uninstall com.swipium.seededlogin`.

Expected with `qa_test_this` (clean data, credentials set):

| Variant | `smoke` | `test_login` | `release_gate` |
| --- | --- | --- | --- |
| `healthy`, `welcome`, `slow` | SHIP | SHIP | gate passes |
| `healthy` without credentials | CAUTION | CAUTION | gate passes |
| `dead`, `spinner` | CAUTION, gate fails | CAUTION, gate fails | CAUTION, gate fails |
| `crash-launch` | BLOCK | BLOCK | BLOCK |
| `crash-details` | SHIP | SHIP | BLOCK |

No APK or key is committed, and the folder is not part of the npm package.
