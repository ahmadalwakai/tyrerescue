# SlipVault

A local-first receipt scanner and transaction organiser for iPhone and iPad, owned by Tyre
Rescue. It shares no code with the rest of this repository.

Users sign in with a Tyre Rescue account (see Accounts). Receipts are never
uploaded: there are no subscriptions, analytics, adverts or chat, and text
recognition is Apple Vision, on the device. English only.

- Bundle id: `uk.tyrerescue.slipvault`
- iOS / iPadOS 17 or later
- Swift, SwiftUI, SwiftData, VisionKit, Vision, Core Image, PDFKit, PhotosUI,
  LocalAuthentication. No third-party packages.

## Accounts

SlipVault uses Tyre Rescue's existing customer account API
(`https://www.tyrerescue.uk/api/mobile/customer/`): `auth/register`,
`auth/login`, `auth/forgot-password`, `auth/resend-verification`, `me` and
`DELETE account`. Nothing was added to the server.

- An account made here is an ordinary Tyre Rescue customer account, and an
  existing customer signs in with the same password. Staff and driver addresses
  cannot register or sign in.
- Emails come from Tyre Rescue. The confirmation and password-reset links open
  pages on tyrerescue.uk.
- The app opens only once the email address is confirmed.
- The session token is kept in the Keychain; the password is not stored. The
  server's token lasts 7 days. A confirmed account stays signed in after that,
  and while offline. A token the server rejects before it runs out (new password,
  suspension) signs the user out.
- Each account on a device has its own receipts. The first one takes the
  receipts saved before accounts existed.
- Deleting the account in the app deletes the Tyre Rescue account. Receipts on
  the device are kept.
- Changing those server routes can break shipped versions of this app.

Before App Store review: the privacy answers in App Store Connect must list name,
email and user ID, the privacy policy must cover this app, the reviewer needs a
confirmed demo account, and guideline 5.1.1(v) may be raised, because the app
requires an account for features that work on the device alone.

## Build and test

Needs a Mac with Xcode 26. Open `SlipVault.xcodeproj`, pick your team under
Signing & Capabilities, and run. From a terminal or CI:

```bash
bash ci/build-and-test.sh
```

It runs the tests on an iPhone simulator, makes a Release build for devices
without signing, and saves screenshots of the tabs, made-up transactions and account screens on
iPhone and iPad to `build/artifacts/`. `ci/codemagic-workflow.yaml` holds the matching Codemagic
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
| `Account/` | Sign-in, session, which receipts belong to whom |
| `Models/` | `Receipt`, `ReceiptPage`, `ReceiptCategory`, `LineItem` (SwiftData) |
| `Parsing/` | Fixed rules that read a transaction out of the recognised text |
| `Storage/` | The database, the receipt files and every change to them |
| `Capture/` | Document camera, photo and file import, image processing |
| `Recognition/` | On-device OCR |
| `Features/` | Screens |
| `Export/` | PDF, share sheet, printing |
| `Security/` | Optional Face ID lock |

## Transactions

A transaction is stored on its receipt, so the original images and the recognised
text stay with it: merchant, date, time, category, subtotal, VAT, total,
currency, payment method, receipt number and line items (name, quantity, unit
price, total price). Amounts are decimals, kept as text in the database.

No AI is used. `Parsing/ReceiptParser.swift` applies fixed rules to the Apple
Vision text, in its reading order. Anything it cannot read is left empty.

- **A new capture opens a review form** once its text has been read. Until the
  user saves, the receipt is listed under "Needs Review". Receipts saved by
  earlier versions are listed there too.
- **Saving needs** a merchant, date, category, total and currency. The rest is
  optional. A transaction can also be typed in by hand.
- **Merchant** is the first of the top five lines that looks like a name.
- **Currency** comes only from a printed symbol or code. `$` and `¥` alone do not
  say which currency, so the user chooses.
- **Dates** are read day first, unless the numbers or a USD receipt show the
  month comes first. Expiry and future dates are ignored.
- **Total** is a figure labelled as a total. "Total to pay" and "amount due" win
  over a plain total; between equals, the one that agrees with the items,
  subtotal plus VAT, or the payment wins. Without a label, two of these must
  agree. A number is never taken for being last or largest.
- **Item count** adds up whole quantities. A weighed line (0.452 kg) counts once.
- **Categories** come from the word lists in `Parsing/CategoryRules.swift`. When
  they do not settle on one, the user chooses.
- The rules are written for English receipts with two decimal places.

## Behaviour worth knowing

- **Originals are never changed.** Enhanced copies are stored beside them. The
  document camera hands over pages it has already cropped and straightened, so
  for scans that page is the original.
- **Nothing is stored from OCR until the user saves it.** The text only pre-fills
  the review form (see Transactions).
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
- No export of the whole collection, no totals across transactions and no
  currency conversion.

## Test on a real device before release

The simulator has no document camera or Face ID, so these need a device: scanning
several pages, refusing and then allowing the camera, locking with Face ID,
sharing, and printing. Check the extracted values against a stack of real
receipts: the tests use typed examples and one generated picture. Accounts need a real round trip as well: register, open
the confirmation email, reset a password, and delete a throwaway account.
