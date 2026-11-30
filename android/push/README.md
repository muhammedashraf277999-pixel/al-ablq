# Enabling push notifications (needs your Firebase project)

Server side is done (v35): tables, `POST/DELETE /api/me/push-token`, and delivery of every in-app notification through Firebase Cloud Messaging HTTP v1. It stays off until you set three environment variables on the server.

1. Firebase console > create a project > add an Android app with your `applicationId` > download `google-services.json` into `android/app/`.
2. Firebase console > Project settings > Service accounts > **Generate new private key**. From that JSON set on the server (`.env`):
   `FCM_PROJECT_ID`, `FCM_CLIENT_EMAIL`, `FCM_PRIVATE_KEY` (paste the key with `\n` for line breaks). Restart the server.
3. In `android/app/build.gradle.kts` add the plugin `id("com.google.gms.google-services") version "4.4.2"` and dependencies `implementation(platform("com.google.firebase:firebase-bom:33.7.0"))`, `implementation("com.google.firebase:firebase-messaging")`.
4. Copy `FolioMessagingService.kt.template` to `app/src/main/kotlin/app/folio/mobile/FolioMessagingService.kt`, register it in `AndroidManifest.xml` (snippet inside the file), and on Android 13+ ask for the `POST_NOTIFICATIONS` permission once after sign-in.
5. After login call `api.registerPushToken(FirebaseMessaging.getInstance().token.await())`; before sign-out call `unregisterPushToken`.

The push contains only a title and a link; open the app to see details (nothing sensitive is sent through Google).
