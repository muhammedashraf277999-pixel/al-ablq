# Muhandes Manager for Android

Native Kotlin + Jetpack Compose app for the Muhandes Manager server. Two Gradle modules:

| Module | What | Built / tested where |
|---|---|---|
| `core` | API client, token refresh, models (pure Kotlin) | `gradle -PcoreOnly :core:test` on any JDK 17/21 (done in CI here) |
| `app`  | Compose UI, Keystore token storage, biometric lock, location | Android Studio |

## Open and run
1. Android Studio (Ladybug or newer) > **Open** the `android/` folder. Let Gradle sync. If it suggests newer plugin/library versions, accept them (versions in `app/build.gradle.kts` were chosen without access to Google's Maven here, so Studio may bump them).
2. Server address: `app/build.gradle.kts` > `SERVER_URL`. Debug builds use `http://10.0.2.2:3000` (the emulator's view of your PC running `run-local.ps1`); release must be `https://`.
3. Run on an emulator or a phone. Sign in with company code, e-mail, password and the 6-digit code.
4. Server side already supports it (v30+): Bearer tokens, token rotation with theft detection, in-app account deletion, `/api/public/app-config` version gate.

## Security design
- Tokens: 15-minute access token + rotating refresh token, stored only as AES-256-GCM ciphertext under a non-exportable Android Keystore key; backups disabled; reuse of an old refresh token revokes the whole session on the server.
- Transport: HTTPS only (`cleartextTrafficPermitted=false`), system CAs only, optional certificate pinning (see `network_security_config.xml`). Debug builds alone may use http to `10.0.2.2`.
- App lock: fingerprint/face/screen-lock on launch and after 60 s in the background. `FLAG_SECURE` hides the app from screenshots/recents.
- Least data: no analytics or ad SDKs; location is read once on Clock in/out, foreground only; nothing about the company is cached on disk (the app is online-only in v1).
- Server-side authority: every rule (licence, seats, permissions, work-area check) is enforced by the server; the app only displays.

## Not in v1 (honest list)
- Offline mode / local database (the web app has it; porting the encrypted outbox is a separate step).
- Push notifications (needs a Firebase project and a server key; the design is: server stores an FCM token per device in a new table and sends on notification events).
- Play Integrity attestation (needs Google Cloud setup; hook point: send the integrity token in the login body and verify it server-side).
- Certificate pins (you must add them for your final domain).
- The code in `app/` was written without being compiled (no Android SDK in the authoring environment): expect to fix a few import/version issues on first sync.

## v34 additions
- Workspace card on Home (plan, state, seats, days left, announcement, maintenance flag; same data as the web sidebar).
- Finance tab (owners and people with the finance permission only; the server enforces it): this month's net profit, revenue, expenses, receivables and the quotes list. Core parsing is unit-tested (11 tests).
