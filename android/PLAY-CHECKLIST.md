# Google Play release checklist

**Account:** Play Console developer account (one-time fee). Organisation accounts need a D-U-N-S number; personal accounts must complete the closed-testing requirement (check current rules in Play Console before planning dates).

## Build
- [ ] Change `applicationId` (cannot change after first upload) and `SERVER_URL` (https) in `app/build.gradle.kts`.
- [ ] `targetSdk` meets Play's **current** requirement (the file targets 36; verify in Play Console > Policy > App content > Target API).
- [ ] Build an **Android App Bundle**: Build > Generate Signed App Bundle. Enrol in **Play App Signing**; keep the *upload* key offline and backed up (never commit `.jks` or passwords).
- [ ] `versionCode` increases on every upload. 64-bit only code (Compose/OkHttp: already true).
- [ ] Add certificate pins (`network_security_config.xml`) with a backup pin.
- [ ] Run `./gradlew lintRelease` and the pre-launch report in Play Console.

## Store listing
- [ ] Short/full description (Arabic + English), 512x512 icon, 1024x500 feature graphic, 2+ phone screenshots (take them on a test company, not real data).
- [ ] Privacy policy URL: `https://YOUR-DOMAIN/privacy` (live page in the web app; have it reviewed legally).
- [ ] **Account deletion** (required for apps that create accounts): in-app *More > Delete my account* and web page `https://YOUR-DOMAIN/delete-account`. Enter both in Play Console > App content > Data safety > Account deletion.

## App content declarations
- [ ] **Data safety form** answers (what this app does):
  - Collected & linked to user: name, email, phone (optional), user ids, work content (hours, tasks, projects), approximate/precise location (only on attendance clock events), device model name (session label).
  - Purpose: app functionality, account management, security. **No** advertising, **no** analytics, **no** sale/sharing with third parties.
  - Encrypted in transit: yes (TLS). Users can request deletion: yes.
- [ ] **Permissions**: INTERNET; ACCESS_FINE/COARSE_LOCATION (foreground only, for attendance). No background location, no SMS/contacts/storage. If asked for a location declaration: "required to verify on-site attendance, requested only when the user taps Clock in/out".
- [ ] Target audience: adults (18+), not for children. Content rating questionnaire (business app: no objectionable content).
- [ ] App access: reviewers cannot sign in without credentials. Provide a **demo company** login in *App access* (a test company with an owner-less staff account and a working TOTP is awkward, so create a staff user with no 2FA requirement, or provide a recovery code).
- [ ] Financial features declaration: the app shows company figures but does not process payments (subscriptions are paid outside the app, by bank transfer, so Google Play Billing is not used; state this honestly: the app contains no purchase flow).
- [ ] Government/health/news/VPN declarations: not applicable.

## Policy gotchas for this app
- Do **not** add a subscription purchase screen inside the app that links to outside payment without reading the current Play payments policy.
- Keep the version gate (`MOBILE_MIN_VERSION`) so you can force very old versions to update after a security fix.
- Any new permission or SDK changes the Data safety form: update it in the same release.
