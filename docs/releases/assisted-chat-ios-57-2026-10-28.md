# Assisted Chat iOS 1.0.13 (57) — 28 October 2026

Built and uploaded through Codemagic. Apple confirms VALID and IN_BETA_TESTING; internal groups ty and ts both have build 57.

- Native build: https://codemagic.io/app/6ad9805ca90d8e2419527279/build/6ae23fc5206ce93970c6f5dc
- Upload of the same verified IPA: https://codemagic.io/app/6ad9805ca90d8e2419527279/build/6ae244ef206ce93970c6f78e
- Native source: 8bbf4f985488e5f3ce572e9aa1a713b902032697 on codex/assisted-chat-ios57-20261028
- Upload workflow: 0e869fe739a599ac65a09a9ccbfb2c25dba1dca6 on codex/assisted-chat-ios57-upload-20261028
- Apple app: 6786223270; bundle: uk.tyrerescue.assistedchat
- Apple build/delivery: 86876aaa-25de-4cee-bff8-6d4e7c2600fe
- IPA SHA256: 76fb895a4f9b89fb85640f6fe81773bcc9e4bbd95a1cbb34fc09f64d5382288f

The source preserves released build 56 (1.0.13, including bOnline and chat reliability changes). Its only native release changes are the build-number bump, the selected seven-second WAV, its provenance note, and expo-notifications sound bundling. Divergent work in the main working directory was not substituted for the released baseline.

Verification: TypeScript passed; 396 tests passed; both notification configuration guards passed; ESLint reported 0 errors and 63 existing warnings. The Mac build verified distribution signing and production APNs. Independent local IPA inspection verified the source identity and that assisted_notification.wav exists in the app bundle with the exact selected hash, PCM16 mono 44,100 Hz, 308,700 frames (7 seconds). Foreground chat tones remain unchanged.

An EAS upload request encountered a roughly 39-minute free-tier queue and was canceled before transfer. Codemagic uploaded the exact already-built IPA through the existing Vibeset Codemagic Apple integration. No duplicate upload, rebuild, re-signing, external beta review, or public App Store submission was requested.

Temporary Codemagic signing and artifact-URL groups were removed. Existing Apple credentials and integration remain unchanged. Local release evidence and IPA are under C:/tyrerescue/.vercel/ios57-*.

The server change selecting assisted_notification.wav remains local and was not deployed by this native release. External pushes need that server change deployed before using the custom sound. Background/locked-screen playback on a physical iPhone has not been tested.
