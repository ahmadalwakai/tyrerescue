# Routes release — 2 December 2026

Server, admin app and driver app for day routes. What the feature does is in
[driver-routes.md](../driver-routes.md).

## Server

- Source: `c1178576` on `master`, pushed and deployed by the Vercel Git integration.
- Production deployment: `dpl_BsLyhfMfYwhnuGdJf6drCmvk2SBq`, Ready.
- Migration `0046_driver_routes` was applied to production earlier the same day.
- Checked after deployment: `/api/mobile/admin/routes` and `/api/driver/day-route`
  answer 401 without a session, the home page answers 200. Not exercised with a
  signed-in admin or driver.

## Assisted Chat iOS 1.0.19 (63)

- Codemagic build `6b10446c7db6af2a2766b2f9`, workflow `assisted-ios63-native`,
  finished in 6 minutes 31 seconds, including the App Store Connect publishing step.
  <https://codemagic.io/app/6ad9805ca90d8e2419527279/build/6b10446c7db6af2a2766b2f9>
- Source: `3da1572` on `release/assisted-chat-ios63-20261202`, a frozen snapshot of
  `assisted-chat-app` at `c1178576`: 335 files, manifest
  `158a68c1080547165be47fb694ca3eb67b29ba6ee477fb784923ab4986c812bf`.
- Started from the signed-in Codemagic UI. The upload does not request beta or
  App Store review.
- Before the push, the Codemagic steps up to the native build were run locally from
  an LF checkout of the snapshot: staging, source verification, `npm ci`, typecheck,
  613 tests, notification contract and startup configuration.
- Not verified: processing state in App Store Connect, and the app on a device.

## Tyre Rescue Driver iOS 1.3.2 (23)

- EAS build `721e76ad-b334-46e0-9013-58d0d40e5ec7`, finished.
  <https://expo.dev/accounts/ahmadawadalwakai/projects/tyre-rescue/builds/721e76ad-b334-46e0-9013-58d0d40e5ec7>
- Built from an isolated copy of `driver-app` at `c1178576` (no Android project).
- EAS submission `caa7e27e-a15e-4346-908a-c46933db6259` to App Store Connect was
  scheduled with the build; see the submission page for its result.
- The version moved from 1.3.1 to 1.3.2 because it could not be confirmed whether
  the 1.3.1 train was still open in App Store Connect.
- Not verified: the app on a device.
