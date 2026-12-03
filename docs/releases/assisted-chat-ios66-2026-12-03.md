# Assisted Chat iOS 1.0.22 (66) — 3 December 2026

Admin app only. No server deploy and no migration.

## Build

- Codemagic build `6b11c7742a25a1c71c7d56be`, workflow `assisted-ios66-native`,
  status finished in 6 minutes 25 seconds, including the App Store Connect
  publishing step.
  <https://codemagic.io/app/6ad9805ca90d8e2419527279/build/6b11c7742a25a1c71c7d56be>
- Upload: `assisted-chat-1.0.22-66.ipa`, bundle `uk.tyrerescue.assistedchat`,
  17,956,191 bytes. altool reported "UPLOAD SUCCEEDED with no errors, 1 warning",
  delivery `6ef61ef6-f73a-4361-96b1-4b2acef399de`.
- Source: `94b91c4` on `release/assisted-chat-ios66-20261203`, a frozen snapshot of
  `assisted-chat-app` at `02cd8a2`: 355 files, manifest
  `c02c9c8bebc3469edde05ba09183f7467bdfbe332d297e7a696829a4551e5f7b`.
- Started from the signed-in Codemagic UI, at the owner's request. The upload does
  not request beta or App Store review.
- App Store Connect, checked after processing: build 66 "Ready to Submit", in the
  two internal groups, 2 invites.

## What is in it since build 65

| Commit | Change |
| --- | --- |
| `ee550d1` | SlipVault release screen, under Setup in More, Tyre Rescue workspace only |

The screen is a record kept by hand (`src/lib/slipvault-app.ts`). SlipVault has no
server, so nothing on it comes from the app or its users. Update it when a release
step moves on.

## Checks

- Before the push, the Codemagic steps up to the native build were run locally from
  an LF export of the snapshot: staging (355 files), source verification, `npm ci`,
  typecheck, 658 tests, notification contract and startup configuration
  (`version=1.0.22 build=66`).
- On Codemagic the same steps passed, then the native project, signing, the arm64
  IPA export and its verification.

## Warning from the upload

Code 90725: the app was built with the iOS 26.2 SDK. From April 2027 uploads must be
built with the iOS 27 SDK (Xcode 27). The workflow pins Xcode 26.2, so it needs a
newer Xcode before then.

## Not verified

- The app on a device.

## State of the branches

`02cd8a2` and the commits before it are on the local branch
`fix/assisted-chat-review-and-address-search` and are not pushed. Only the release
branch was pushed.
