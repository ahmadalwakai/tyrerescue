# Assisted Chat iOS 1.0.21 (65) — 3 December 2026

Admin app only. No server deploy and no migration: nothing in this build needs an
endpoint that production does not already have.

## Build

- Codemagic build `6b11472d620e0c1c9d750f6a`, workflow `assisted-ios65-native`,
  status finished in 5 minutes 44 seconds, including the App Store Connect
  publishing step.
  <https://codemagic.io/app/6ad9805ca90d8e2419527279/build/6b11472d620e0c1c9d750f6a>
- Upload: `assisted-chat-1.0.21-65.ipa`, bundle `uk.tyrerescue.assistedchat`,
  17,948,249 bytes. altool reported "UPLOAD SUCCEEDED with no errors, 1 warning",
  delivery `2f57fa52-c851-45cf-b3e1-38fa2ab7146d`.
- Source: `ee48cbe` on `release/assisted-chat-ios65-20261203`, a frozen snapshot of
  `assisted-chat-app` at `8da69022`: 351 files, manifest
  `12c5f1ed780e503c58e0fba0f2e8046a8446672289a3420d6a52decf7d6eb72c`.
- Started from the signed-in Codemagic UI, on the owner's go-ahead. The upload does
  not request beta or App Store review.

## What is in it since build 64

| Commit | Change |
| --- | --- |
| `a5e16063` | Review fixes: security and UX |
| `9b4e8f79` | Booking address search |
| `5bd5ec97` | Route map on web |
| `1deac60f` | Route time from live traffic |
| `0e476a45` | Routes screen timings |
| `aa70dc6c` | Home screen and booking detail design pass |

## Checks

- Before the push, the Codemagic steps up to the native build were run locally from
  an LF export of the snapshot: staging (351 files), source verification, `npm ci`,
  typecheck, 656 tests, notification contract and startup configuration
  (`version=1.0.21 build=65`).
- On Codemagic the same steps passed, then the native project, signing, the arm64
  IPA export and its verification.

## Warning from the upload

Code 90725: the app was built with the iOS 26.2 SDK. From April 2027 uploads must be
built with the iOS 27 SDK (Xcode 27). The workflow pins Xcode 26.2, so it needs a
newer Xcode before then.

## Not verified

- Processing state in App Store Connect, and the build appearing in TestFlight.
- The app on a device.

## State of the branches

`8da69022` and the three commits before it (`0e476a45`, `a3e46bd5`, `aa70dc6c`) are
on the local branch `fix/assisted-chat-review-and-address-search` and are not pushed.
Only the release branch was pushed.
