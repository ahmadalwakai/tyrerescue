# Welcome to your Expo app 👋

This is an [Expo](https://expo.dev) project created with [`create-expo-app`](https://www.npmjs.com/package/create-expo-app).

## Customer notification upgrade

The approved customer chime is `assets/sounds/tyre_rescue_chime.wav` (1.85 seconds, mono 44.1 kHz PCM WAV; SHA-256 `f131db5a38fd54a1311587754193fd55707b8566e2e99831fe0644025db55173`). It is bundled through `expo-notifications`, not downloaded or played by a background JavaScript loop. A new signed iOS build is required. The signed application and its provisioning profile must enable `com.apple.developer.usernotifications.time-sensitive`; the IPA verifier checks this and the exact packaged sound against the frozen source manifest. This feature does not request Critical Alerts or bypass Silent Mode.

New clients register notification version 1. Their notification buttons open the authorized booking, support/chat thread or completed-service report after navigation and account hydration are ready. Older registered clients retain their existing sound and tracking destination. **Account → Notifications** displays the phone's permission, sound and banner settings, with controls to request permission or open system settings. Returning from settings refreshes permission and device registration. Token rotation preserves account/guest boundaries and retries registration without losing the previous token after a network failure.

The backend upgrade requires migration **`0041_customer_push_outbox`** before setting the server-only **`CUSTOMER_PUSH_OUTBOX_ENABLED=true`**. Deploy the worker route and its `/api/cron/customer-push` schedule together, using the existing `CRON_SECRET`. If enhanced Expo push security is enabled, configure the server-only `EXPO_ACCESS_TOKEN` as well. The disabled mode preserves existing direct sending and does not query the new database column. No migration or production flag is changed by these source edits.

With the outbox enabled, each event/device is recorded before immediate dispatch. A once-per-minute worker recovers due work, applies bounded backoff to transient failures, checks Expo receipts, suppresses stale events and removes invalid device registrations. Every delayed send rechecks the frozen account/booking/subscription relationship. An Expo ticket means the relay accepted the request; `provider_accepted` means APNs/FCM accepted it, not that the phone displayed it or that the customer read it. Retries are at-least-once: event deduplication and collapse identifiers reduce duplicates but cannot guarantee exactly-once display after an ambiguous network timeout. Completed records are retained for 30 days.

Nearby alerts now originate from accepted driver location updates, with a cron catch-up. The current driver must still be assigned and en route, with a valid primary GPS fix no more than 90 seconds old and within 0.35 miles of the booking pin. This is physical proximity, not a promised route ETA. Nearby and arrived notifications use Time Sensitive delivery for capable clients and expire after two minutes. Ordinary booking updates and messages retain normal interruption behavior. The tracking screen no longer emits a duplicate local nearby notification.

The app badge reflects unread customer-facing messages using authoritative read markers. Private staff threads and internal notes are excluded. Successful read acknowledgements, incoming notifications and foreground refreshes update it; offline refresh failures preserve the last known count. Account changes invalidate pending badge requests and notification navigation.

Before releasing, regenerate the next release's frozen source manifest and verify the signed build on an iPhone: normal/Time Sensitive permissions, Silent Mode/Focus, foreground/background/cold-start taps, notification actions, denied permissions, token rotation, account changes, driver-nearby deduplication, unread badges and the approved sound. Check the outbox for rejected/unknown receipts without labeling them as confirmed device delivery. The new chime and native entitlements cannot be verified by web or mocked tests alone.

## My invoices and saved addresses

**Account → My invoices** collects the signed-in customer's available paid-booking invoices. Search by booking reference, vehicle, address or date. Download opens the existing authenticated invoice capability; **Share PDF** downloads the PDF using the customer's bearer session and shares the file through the phone's share sheet. Web shares a PDF file when supported and otherwise offers a PDF download. Failed refreshes and offline account snapshots cannot open invoice files. Temporary native PDFs remain in the app's private cache for a 15-minute grace period after the sharing window settles so recipient apps can open them. Cleanup runs while the app is active; after the app stops, expired files are removed on the next share or by OS cache eviction. Failed, unshared downloads are removed immediately, and account changes cancel pending downloads. The existing PDF route rechecks ownership and payment status.

**Account → Saved addresses** supports adding, editing and removing up to 20 addresses, named Home, Work or a custom label. Select a searched address or current location, check the pin and save. Addresses belong to the signed-in account and sync through the customer API. During booking, expand **Saved addresses**, choose a place and explicitly confirm it after a fresh service-area check. Editing/removing a saved address does not change existing bookings. Precise saved addresses are not cached in local account snapshots, and the database removes them when an account is deleted/anonymized.

Apply migration **`0040_customer_saved_addresses`** through the repository's reviewed migration process before enabling saved addresses. It creates the owner-scoped table, enforces the maximum with unique slots, and installs the account-anonymization cleanup trigger. No production migration runs automatically. Invoice sharing adds SDK-compatible `expo-file-system` and `expo-sharing`; include them in the next native build and regenerate that release's frozen source manifest. Test PDF downloading/sharing on physical iPhone and Android devices before release. No release or production migration is performed by these source changes.

## Read tyre size from a photo

The **About your tyre** step offers **Scan tyre size** and **Choose a photo to scan** in native iPhone and Android builds. Recognition runs on the device using Apple Vision or bundled Google ML Kit; scanning does not upload the photo, call an API, or need a downloaded recognition model. The separate booking photo attachment still uploads only when the customer uses that existing control.

The customer reviews the photo and explicitly confirms a size before the three size fields change. Multiple readings require a selection. Unreadable photos, denied camera access and failed scans keep manual entry and the existing tyre-size help request available. Scanning only suggests complete metric markings (including R/ZR and P/LT prefixes); it never diagnoses damage, establishes fitment, guesses missing digits or assumes a missing profile. Uncommon/nonmetric sizes remain manual. Editing the fields, cancelling or leaving the screen invalidates pending results.

The local Expo module lives in `modules/customer-tyre-scanner` and is discovered by Expo Autolinking on both platforms. **A new native build is required**; Expo Go, web and older installed builds omit the scanner and retain manual entry. No new backend credentials or database migration is needed for this feature. Camera/photo usage descriptions now include scanning. The reviewed release-source allowlist includes its exact Swift, podspec, Kotlin, Gradle and manifest files; regenerate the frozen source manifest only as part of the next requested release.

Before releasing, compile both native targets and test on physical iPhone and Android devices with real sidewall photos: camera and library, rotated/portrait/landscape images, HEIC/JPEG, poor light, unreadable text, multiple sizes, denied permission, cancellation, repeated taps and offline scanning. Confirm that no size changes before approval and that changed sizes clear previous tyre selections/quotes through the existing booking flow. Parser and mocked lifecycle tests do not establish real-photo recognition accuracy or native compilation success.

## Completed-service reports and iPhone Live Activities

Completed bookings now link to `/service-report?ref=...`. The API checks the signed-in booking owner or the device's existing booking capability. It returns recorded service/tyre details, customer-facing driver images shared during the service, a settled invoice link, and private editable feedback. The report does not claim that booked tyre data proves physical fitment. No photos are invented when none were shared.

Apply backend migrations `0038_customer_service_feedback` and `0039_customer_live_activities` through the repository's reviewed migration process before releasing clients that use these features. No production migration is performed by the app or its startup.

Live Activities use the local Expo module in `modules/customer-live-activity` and the widget target generated by `plugins/with-customer-live-activity.cjs`. They require an iOS native rebuild; Expo Go, Android and web safely omit the control. On supported iPhones, the customer chooses **Follow on Lock Screen** while the fitter is en route. Updates include only the reference, first name, service status and fresh expected-arrival time. Updates stop on completion, cancellation, explicit stop or sign-out; stale data hides the estimate.

The Next.js server needs these **server-only** environment variables:

| Variable | Value |
| --- | --- |
| `CUSTOMER_LIVE_ACTIVITIES_ENABLED` | `true` after setup and migrations |
| `CUSTOMER_APNS_KEY_ID` | Identifier of the Apple APNs signing key |
| `CUSTOMER_APNS_TEAM_ID` | Apple Developer team identifier |
| `CUSTOMER_APNS_PRIVATE_KEY` | APNs `.p8` private key, stored as a secret; PEM newlines or escaped `\n` are supported |
| `CRON_SECRET` | Existing secret protecting the scheduled backend routes |

Never prefix APNs credentials with `EXPO_PUBLIC_` or commit them. The APNs topic is fixed to `uk.tyrerescue.customer.push-type.liveactivity`; the native signing environment chooses sandbox or production. These are ActivityKit push tokens, not Expo notification tokens. The backend schedules a refresh every minute and immediately after booking-status notifications, with database throttling and an eight-hour registration lifetime. The feature availability endpoint hides the start control while server configuration is incomplete.

The widget bundle identifier is `uk.tyrerescue.customer.liveactivity`. EAS extension credentials metadata is generated by the config plugin. The Codemagic signing workflow requires `CUSTOMER_IOS_LIVE_ACTIVITY_PROFILE_BASE64` when this extension target is present: an App Store provisioning profile for that exact bundle identifier, using the same team and distribution certificate as the main app. Store it in the existing signing secret group. Legacy builds without the extension still use only the main app profile. The workflow validates and signs both targets and exports both profile mappings; no credentials are supplied to dependency installation or prebuild. Keep the extension version/build equal to the containing app, and regenerate the frozen source manifest as part of the next explicitly requested release.

Before shipping, verify a signed build on a real iPhone: start while en route, lock the phone, update the driver's location/status with the customer app backgrounded, verify arrival/completion, stop/restart, sign out, and check stale/offline behavior. Native compilation, APNs delivery and the Lock Screen/Dynamic Island presentation cannot be verified by web or mocked tests.

## Get started

1. Install dependencies

   ```bash
   npm install
   ```

2. Start the app

   ```bash
   npx expo start
   ```

In the output, you'll find options to open the app in a

- [development build](https://docs.expo.dev/develop/development-builds/introduction/)
- [Android emulator](https://docs.expo.dev/workflow/android-studio-emulator/)
- [iOS simulator](https://docs.expo.dev/workflow/ios-simulator/)
- [Expo Go](https://expo.dev/go), a limited sandbox for trying out app development with Expo

You can start developing by editing the files inside the **app** directory. This project uses [file-based routing](https://docs.expo.dev/router/introduction).

## Get a fresh project

When you're ready, run:

```bash
npm run reset-project
```

This command will move the starter code to the **app-example** directory and create a blank **app** directory where you can start developing.

## Learn more

To learn more about developing your project with Expo, look at the following resources:

- [Expo documentation](https://docs.expo.dev/): Learn fundamentals, or go into advanced topics with our [guides](https://docs.expo.dev/guides).
- [Learn Expo tutorial](https://docs.expo.dev/tutorial/introduction/): Follow a step-by-step tutorial where you'll create a project that runs on Android, iOS, and the web.

## Join the community

Join our community of developers creating universal apps.

- [Expo on GitHub](https://github.com/expo/expo): View our open source platform and contribute.
- [Discord community](https://chat.expo.dev): Chat with Expo users and ask questions.
