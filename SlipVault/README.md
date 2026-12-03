# SlipVault

A local-first receipt scanner and organiser for iPhone and iPad, owned by Tyre
Rescue. It shares no code, data or server with the rest of this repository.

No accounts, backend, API calls, subscriptions, analytics, adverts or chat. Text
recognition is Apple Vision, on the device. English only.

- Bundle id: `uk.tyrerescue.slipvault`
- iOS / iPadOS 17 or later
- Swift, SwiftUI, SwiftData, VisionKit, Vision, Core Image, PDFKit, PhotosUI,
  LocalAuthentication. No third-party packages.

## Build and test

Needs a Mac with Xcode 26. Open `SlipVault.xcodeproj`, pick your team under
Signing & Capabilities, and run. From a terminal or CI:

```bash
bash ci/build-and-test.sh
```

It runs the tests on an iPhone simulator, makes a Release build for devices
without signing, and saves screenshots of the four tabs on iPhone and iPad to
`build/artifacts/`. `ci/codemagic-workflow.yaml` holds the matching Codemagic
entries.

## TestFlight

The Codemagic workflow `slipvault-ios-testflight` signs a Release build with the
stored `slipvault_app_store` profile and uploads it to App Store Connect, where
the app is listed as "SlipVault Receipts" (Apple ID 6842627504). It does not send
the build to external testers or to App Store review. Raise
`CURRENT_PROJECT_VERSION` before each new upload.

## Layout

| Folder | What it holds |
| --- | --- |
| `App/` | Start-up, tabs, navigation |
| `Models/` | `Receipt`, `ReceiptPage`, `ReceiptCategory` (SwiftData) |
| `Storage/` | The database, the receipt files and every change to them |
| `Capture/` | Document camera, photo and file import, image processing |
| `Recognition/` | On-device OCR |
| `Features/` | Screens |
| `Export/` | PDF, share sheet, printing |
| `Security/` | Optional Face ID lock |

## Behaviour worth knowing

- **Originals are never changed.** Enhanced copies are stored beside them. The
  document camera hands over pages it has already cropped and straightened, so
  for scans that page is the original.
- **Nothing is filled in from OCR.** Title, merchant, category and notes start
  empty. The date starts as the day the receipt was added.
- **Language correction is off**, so recognised text is not rewritten. A user's
  edits are stored apart from the recognised text and survive re-reading.
- **Photos chosen together** become the pages of one receipt. A photo is
  straightened only when all four edges of the paper are clear.
- **Importing the same file again** opens the existing receipt.
- **Files** live in Application Support, in a folder per receipt, with iOS data
  protection. Only file names are stored in the database. Receipts are included
  in the device backup; deleting the app removes them.
- **The lock** uses Face ID or Touch ID with the passcode as fallback. It turns
  itself off if the device no longer has a passcode.
- The `Category` model is named `ReceiptCategory`, because the Objective-C
  runtime already has a `Category` type.

## Limits

- Up to 50 pages and 40 MB per imported file. Password-protected PDFs are refused.
- No manual crop editor for imported photos.
- No amount or currency field, and no export of the whole collection.

## Test on a real device before release

The simulator has no document camera or Face ID, so these need a device: scanning
several pages, refusing and then allowing the camera, locking with Face ID,
sharing, and printing.
