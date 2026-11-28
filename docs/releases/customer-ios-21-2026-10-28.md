# Tyre Rescue customer iOS 1.0.6 (21) — 28 October 2026

Built and uploaded through Codemagic. Apple confirms `VALID` and `IN_BETA_TESTING`; the internal TestFlight group `tyre rescue` is associated with build 21. Final release evidence was recorded at 19:33 UTC on 28 October 2026.

- Build: https://codemagic.io/app/6ad9805ca90d8e2419527279/build/6ae24a94206ce93970c6f981
- Source: `5dc32577a4a031b1e39b730dcb569d65b2aae5b5` on `codex/customer-ios21-20261028`
- Bundle: `uk.tyrerescue.customer`
- Apple build: `cf6e6b45-0694-4bb8-8391-e4ea19880a30`
- Source manifest SHA256: `252b1b2af2f9835123752b20e02b04db03738bbb1aaed078cc79164268cfbf51`
- IPA: `tyre-rescue-1.0.6-21.ipa`, 32,829,210 bytes
- IPA SHA256: `8481ff7c43c115beb82a3afdb099234eaff79918476b1446494a9979cb3dde1f`

This release includes the reviewed customer interface and booking redesign, support and driver chat routing, and support number `0333 015 2519`. Payment recovery, Stripe callbacks, and dependencies were preserved from the previous release. The frozen customer source contains 109 files. CI includes the exact shared test harness and its two required source files to run all 19 customer test suites in the isolated checkout.

Verification: all 155 customer tests passed, TypeScript passed, and production-source ESLint passed. CI verified the exported IPA before publishing through the existing Vibeset Codemagic Apple integration. Independent local IPA inspection also passed and confirmed the artifact identity above. Physical-device testing has not been performed.

No external beta review or public App Store review was requested. Temporary Codemagic environment groups, local signing files, the local API-token copy, and the local public-build-values copy were removed. Existing Apple credentials remain unchanged.

Local evidence: `.vercel/customer-ios21-final-report.json`, `.vercel/customer-ios21-testflight-status.json`, `.vercel/customer-ios21-ipa-inspection.json`, `.vercel/customer-ios21-cleanup.json`, and `.vercel/customer-ios21-ci-checkout-tests.log`.
