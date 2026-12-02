# Auto-plan and design release — 2 December 2026

Route auto-planning on the server, and Assisted Chat 1.0.20 (64) with the grouped
More sheet and the app-wide design pass. What auto-plan does is in
[driver-routes.md](../driver-routes.md#auto-plan).

## Database

- Migration `0047_route_planner_settings` applied to production (Neon project
  `tyrerescue`, default branch) before the deployment: one new table, nothing
  existing changed. Automatic planning is off until an admin switches it on.

## Server

- Source: `e1f487a0` on `master`.
- GitHub had a webhooks incident at the time of the push and Vercel did not start
  a build for several minutes, so the same commit was also deployed with
  `vercel deploy --prod` (`dpl_2A95sB6nWEnCSV1EvaGHneBfkznj`). The Git deployment
  arrived afterwards and is the one serving production:
  `dpl_5VUuA5QS17F32zetx3DSwCfcjx7J`.
- Checked after deployment: `/api/mobile/admin/routes/settings`,
  `/api/mobile/admin/routes/auto-plan` and `/api/cron/auto-plan-routes` answer 401
  without credentials (they were 405 and 404 before), the home page answers 200.
- New cron: `/api/cron/auto-plan-routes` at 18:00 UTC daily.
- Not exercised with a signed-in admin, and the cron has not fired yet.

## Assisted Chat iOS 1.0.20 (64)

- Codemagic build `6b1062a87db6af2a2766c0ca`, workflow `assisted-ios64-native`.
  <https://codemagic.io/app/6ad9805ca90d8e2419527279/build/6b1062a87db6af2a2766c0ca>
- The build finished and uploaded `assisted-chat-1.0.20-64.ipa` to App Store
  Connect at 18:38 UTC: "UPLOAD SUCCEEDED with no errors, 1 warning", delivery
  `8e1e6f35-ae00-4c36-8edf-df957a8e1775`. The workflow uploads only
  (`submit_to_testflight: false`): the build reaches TestFlight's internal testers
  once Apple has processed it, and is not sent to beta review for external testers.
  Apple's processing was not checked.
- The warning (90725): from April 2027 uploads must be built with the iOS 27 SDK
  (Xcode 27). This build used Xcode 26.2.
- Source: `89e7c40` on `release/assisted-chat-ios64-20261202`, a frozen snapshot of
  `assisted-chat-app` at `e1f487a0`: 337 files, manifest
  `25823ccf72396e1eccaeb149c09d5532668e0988e6e95aed5d38dee27e3d53e6`.
- Before the push, the Codemagic steps up to the native build were run locally from
  an LF checkout of the snapshot: staging, source verification, `npm ci`, typecheck,
  618 tests, notification contract and startup configuration.
- The design was reviewed in a web preview without an admin session, so screens
  were seen without real data. Not verified: the app on a device.

The driver app is unchanged in this release.
