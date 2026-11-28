# Assisted Chat iOS 1.0.14 (58) — 28 October 2026

The native release was built and uploaded through Codemagic. Apple confirms `VALID` and `IN_BETA_TESTING`; internal groups `ty` and `ts` are both associated with build 58. The compatible server was promoted to both `www.tyrerescue.uk` and `tyrerescue.uk` at 20:26:11 UTC. Final release evidence was recorded at 20:26:36 UTC.

The native update adds scheduled appointments with availability and UK time handling, reviewable call-note extraction, registered-customer and first-time App Store download counters, and chat history-gap recovery. It preserves the released bOnline call flow, manual payment confirmation, inbox tabs and search, failed-message retries, and notification startup safeguards. The selected seven-second external notification sound and foreground chat tones are unchanged from build 57.

- Native build: https://codemagic.io/app/6ad9805ca90d8e2419527279/build/6ae2560e206ce93970c6fd93
- Source: `0a83aaeed5af554db2823c7a0217b2eecc22c884` on `codex/assisted-chat-ios58-20261028`
- Version/build: `1.0.14 (58)`
- Apple app: `6786223270`; bundle: `uk.tyrerescue.assistedchat`
- Apple build: `c746c4f1-70d9-4473-8b8b-22f536cbaa85`
- IPA: `assisted-chat-1.0.14-58.ipa`, 17,816,559 bytes
- IPA SHA256: `69f6a99006b9e4bf4c206d27814e923b84a7c1ab4de9f57d327a1b9104898a4a`
- Frozen app source: 303 files
- Source manifest SHA256: `09cd27df344328884348d0b00300350f95c61d6f6b45fbe05145997a59e33356`
- Bundled notification WAV SHA256: `0479a7f42bbb815ba38f824c9b619fd70ace09ea381aa4c80ea692b723628ea2`

Native verification passed: 486 tests, TypeScript, both notification configuration guards, and ESLint with 0 errors and 63 existing warnings. The CI retry adds the missing cross-app `.easignore` fixture; the frozen 303-file app source is unchanged. The notification guards also passed in the actual CI checkout after that correction. The workflow used the existing Vibeset Codemagic Apple integration. No external beta review or public App Store review was requested.

Independent local IPA inspection verified the source identity, arm64 architecture, signed entitlements, production APNs, and App Store distribution profile. Mac code-signature verification is bound to the exact IPA SHA256. The compiled bundle contains the new scheduling, call-review, and audience UI markers. `assisted_notification.wav` matches the selected source exactly: PCM16, mono, 44,100 Hz, 308,700 frames, and 7 seconds. All four sound assets and the source app icon remain unchanged from build 57.

The compatible server release is `dpl_87xHXXP6ogYa4fQKeQ64rz66XKFW`, built from the reviewed source at `.vercel/assisted-server-compatible-20261028`. All 1,422 uploaded source-file hashes were verified against manifest SHA256 `81d6546c203c885c83c6c226ca88f9ae394002eca21aa85725d2b1688851942a`. Both live domains resolve to this deployment in `READY` state. The deployed notification selector requests `assisted_notification.wav` for iOS external notifications.

Independent source review found no blocking issue in the chat compatibility changes: production private booking-chat creation and participant-or-assignee access are retained; Customer21 guest driver chat remains scoped to an exact booking; customer/driver chat uses the current assignee for reads, push routing, send rechecks, and unread filtering. The runtime does not depend on the deferred owner column, and Assisted58 endpoint/response shapes remain compatible. Existing production bOnline and payment implementations are preserved.

Server verification passed: 52 focused tests across 5 compatibility suites, Next route type generation, and deployment TypeScript checking. Tests used mocked external services and disposable PGlite databases. Prior test evidence was retained for the unchanged scheduling, call capabilities, statistics, notification sound, and bOnline features; the superseded private-owner behavior was excluded.

All 8 candidate probes and 9 post-promotion probes passed. These checked public pages, expected unauthenticated API rejection, and invalid-input handling for availability, with application response bodies verified. They sent no pushes and created no bookings. A bounded runtime-log query for error/fatal entries from 20:26:11 to 20:26:23 UTC returned zero entries; this short observation window is not a sustained production-health check.

Private-owner hardening is deferred. Only the nullable `private_driver_user_id` column has been added; no owner backfill, immutable guard, or migration-completion marker has been applied. The strict privacy candidate, `dpl_Bn42Yc5T7gZYWGE6DuTh2GVspLap`, was not promoted. The read-only production audit found 23 private booking threads with no creation-time participant timestamp match. Historical code inserted conversations and participants in separate database calls, so timestamp equality cannot establish their original owners. Ownership must not be inferred from the surviving participant or current booking assignment. The existing App Store aggregate tables require no new table migration for this release.

The temporary Codemagic signing group, local temporary signing files, and local Codemagic token copy were removed. The existing public environment group and Apple credentials remain unchanged.

Physical iPhone testing, including background/locked-screen sound playback, and authenticated production end-to-end testing have not been performed. The native read-receipt UI accepts an optional server marker; neither the production baseline nor the reviewed server candidates supply `peerReadUpTo`, so its display is not verified by this release record.

Local native evidence: `.vercel/ios58-codemagic-download.json`, `.vercel/ios58-ipa-inspection.json`, `.vercel/ios58-testflight-groups.json`, and `.vercel/ios58-cleanup.json`. Source and test evidence: `.vercel/ios58-integration-report.json`, `.vercel/ios58-ci-source.json`, `.vercel/ios58-source-manifest.json`, `.vercel/ios58-codemagic-build.json`, `.vercel/ios58-tests-final.log`, `.vercel/ios58-typecheck.log`, `.vercel/ios58-lint.log`, and `.vercel/ios58-notification-guards.log`.

Server evidence under `.vercel/assisted-server-compatible-20261028/`: `release-manifest.json`, `deployment-receipt.json`, `candidate-checks.json`, `live-checks.json`, and `runtime-log-check.json`. The combined completion receipt is `.vercel/ios58-release-complete.json`.
