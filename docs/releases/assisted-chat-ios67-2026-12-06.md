# Assisted Chat iOS 1.0.23 (67) — 6 December 2026

Admin app only. No server deploy and no migration: Quick entry calls
`/api/admin/quick-book` and `/api/availability/slots`, which production already has,
with the same request body as before.

## Build

- Codemagic build `6b14da302a25a1c71c7e72fe`, workflow `assisted-ios67-native`,
  status finished in 4 minutes 46 seconds (03:44:54 to 03:49:40 UTC), including the
  App Store Connect publishing step.
  <https://codemagic.io/app/6ad9805ca90d8e2419527279/build/6b14da302a25a1c71c7e72fe>
- Upload: `assisted-chat-1.0.23-67.ipa`, bundle `uk.tyrerescue.assistedchat`,
  18,030,537 bytes. altool reported "UPLOAD SUCCEEDED with no errors, 1 warning",
  delivery `efc2175e-4cf4-4cee-ba42-1e7eba47f85f`.
- Source: `7894b68` on `release/assisted-chat-ios67-20261206`, a frozen snapshot of
  `assisted-chat-app` at `a5206f6`: 370 files, manifest
  `ca129dd28235e9c52ffa8bf769987f68c99afcf08cf66b2278f5ae939a4201d2`.
- Started at the owner's request from the signed-in Codemagic page, with the same
  request the "Start new build" button sends (`POST /api/v3/apps/{app}/builds` with
  the branch and workflow). The build dialog kept reporting "codemagic.yaml not found"
  for the new branch, although the file is valid and the build machine read it. The
  upload does not request beta or App Store review.
- App Store Connect, checked after processing: build 67 "Ready to Submit", expires
  in 90 days, in the two internal groups `ts` and `ty` (both have access to all
  builds). The external group is not associated with it, and the owner decided
  internal testing is enough, so no external beta review was requested.

## What is in it since build 66

| Commit | Change |
| --- | --- |
| `e67fa42` | Quick entry: free-text booking with price & ETA, missing fields in yellow |

## Release checks changed

- `verify-ipa.py` no longer requires "Call assistance" and "Review extracted details".
  Those strings only live in `CallBookingReviewCard`, which Quick entry replaced, so
  they are not in the shipped bundle. It now requires `quick-entry-card`,
  "Get price & ETA", "Use postcode centre (approx.)" and
  "Type at least a size and a postcode.".
- `verify-source.cjs` checks that the booking screen renders `QuickEntryComposer`
  with the same markers.

## Checks

- Before the push, the Codemagic steps up to the native build were run locally from
  an LF export of the release tree: staging (370 files), source verification,
  `npm ci`, typecheck, 784 tests, notification contract and startup configuration
  (`version=1.0.23 build=67`). An `expo export --platform ios` Hermes bundle of the
  staged app contained all 39 required markers.
- On Codemagic the same steps passed, then the native project, signing, the arm64
  IPA export and its verification.

## Warning from the upload

Code 90725: the app was built with the iOS 26.2 SDK. From April 2027 uploads must be
built with the iOS 27 SDK (Xcode 27). The workflow pins Xcode 26.2, so it needs a
newer Xcode before then.

## Not verified

- The app on a device.

## State of the branches

`a5206f6` (freeze) and `e67fa42` (Quick entry) are on the local branch
`feat/assisted-chat-quick-entry` and are not pushed. Only the release branch was
pushed.
