# القرآن (Quran iOS) — build & deploy instructions

A complete, self‑contained native iOS app to read, listen to and browse the
Quran. This document is the full set of instructions: what was built, how the
data was produced, how to build it, and the exact one‑time steps to ship it to
TestFlight via Codemagic. The author works on Windows and **cannot compile
locally** — all building happens on Codemagic's macOS instances.

---

## 1. What this is

- **Platform:** native SwiftUI, iOS 17.0+, Xcode 26.2, Swift 5 language mode.
- **Dependencies:** none (no SPM, no CocoaPods).
- **Data:** the entire mushaf (text, one translation, one tafsir) is bundled and
  works offline. Only recitation audio streams on demand.
- **Bundle id:** `uk.tyrerescue.quran` · **Display name:** القرآن.
- **Privacy:** no accounts, no analytics, no tracking. A `PrivacyInfo.xcprivacy`
  declares only UserDefaults / file‑timestamp / disk‑space "required reason" APIs.

It lives in the monorepo `github.com/ahmadalwakai/tyrerescue` under `Quran/`,
alongside the other apps (SlipVault, the Expo apps), and is wired into the same
Codemagic project.

## 2. Repository layout

```
Quran/
  Quran.xcodeproj/                 hand‑authored, objectVersion 77 (synchronized groups)
    project.pbxproj
    xcshareddata/xcschemes/Quran.xcscheme   (shared, so CI can see the scheme)
  Info.plist                       partial plist (UIBackgroundModes=audio, UIAppFonts)
  Quran/                           ← the synchronized source group (auto‑bundled)
    App/        QuranApp.swift, FontLoader.swift
    Models/     Models.swift
    Services/   QuranLibrary, AudioPlayer, AppSettings, BookmarkStore, AudioDownloads, Reciters
    Shared/     ArabicText, Theme, AyahNumberBadge
    Features/   RootView, SurahListView, ReaderView, AyahRowView, SearchView,
                BookmarksView, SettingsView, Player (mini‑bar + sheet)
    Resources/  quran.json, translation_en.json, tafsir_ar.json,
                AmiriQuran-Regular.ttf, OFL.txt
    Assets.xcassets/   AppIcon (1024, no alpha), AccentColor (emerald)
    PrivacyInfo.xcprivacy
  QuranTests/   QuranLibraryTests.swift
  ci/build-and-test.sh
  README.md, ATTRIBUTION.md, Quran-iOS-Build-and-Deploy.md (this file)
```

Because the project uses a **PBXFileSystemSynchronizedRootGroup**, any file you
add under `Quran/Quran/` is compiled/bundled automatically — there is no per‑file
list in the pbxproj to maintain. `Info.plist` sits **outside** that folder (at the
project root) on purpose, so it is used as the Info.plist and not bundled as a
stray resource.

## 3. How the bundled data was produced

Script: `scripts/transform.py` (kept with the build scratch, reproducible).

1. Download three editions from the AlQuran Cloud API:
   `quran-uthmani` (text), `en.pickthall` (translation), `ar.jalalayn` (tafsir).
2. Store every ayah **byte‑verbatim** (only a stray BOM removed) → Tanzil's
   "do not modify" term is satisfied. Add a global ayah index `g` (1…6236) used
   for the islamic.network audio URLs.
3. Emit compact JSON into `Quran/Resources/`:
   - `quran.json` — `{ basmala, surahs[ { number, name, englishName,
     englishNameTranslation, revelationType, hasBismillah, page, juz, ayahs[
     {n,g,t,j,p,s} ] } ] }`
   - `translation_en.json`, `tafsir_ar.json` — `{ "surah:ayah": text }`

The app **never** rewrites this text. The Basmala that the Uthmani edition
concatenates into ayah 1 of surahs 2–114 (except 9) is removed only for display
by `QuranLibrary.displayBody(...)`, which draws it as a header instead. Al‑Fatiha
keeps the Basmala as its ayah 1; At‑Tawbah has none. A `.gitattributes` marks the
JSON as `-text` so git never rewrites line endings or charset.

To regenerate (optional, only if you want to refresh or change editions):

```bash
PYTHONUTF8=1 python -I scripts/transform.py <downloaded-editions-dir> Quran/Quran/Resources
```

## 4. Local build (anyone on a Mac with Xcode 26.2)

```bash
cd Quran
bash ci/build-and-test.sh
```

This runs the unit tests on the newest available iPhone simulator, does a
code‑signing‑free Release build for `generic/platform=iOS`, installs the app on an
iPhone and iPad simulator, and captures screenshots into `build/artifacts/`.

Opening `Quran/Quran.xcodeproj` in Xcode and pressing ⌘R also works.

## 5. One‑time Apple / Codemagic setup (do this once before the first TestFlight)

These cannot be automated from here and must be done once in the Apple and
Codemagic consoles. They mirror exactly what SlipVault uses.

1. **App ID** — in the Apple Developer portal, register an explicit App ID for
   `uk.tyrerescue.quran`. No special capabilities are required (background audio
   does not need an entitlement; it is the `UIBackgroundModes` Info.plist key,
   already present).
2. **App Store provisioning profile** — create an **App Store** distribution
   profile for that App ID, signed by the existing **`vibeset_distribution`**
   Apple Distribution certificate. Upload/store it in Codemagic under the name
   **`quran_app_store`** (the name the `quran-ios-testflight` workflow references).
3. **App Store Connect app record** — create the app record for
   `uk.tyrerescue.quran` in App Store Connect (name: القرآن / "Quran"; primary
   language Arabic; category Education or Reference). The ASC API cannot create
   app records, so this step is manual. TestFlight internal testing needs no
   review.
4. **Integration** — the workflow uses the existing `app_store_connect: Vibeset
   Codemagic` integration (same as SlipVault / Assisted Chat). Nothing new to add.

## 6. Codemagic workflows (already added to `codemagic.yaml`)

Two workflows were appended to the monorepo `codemagic.yaml`:

- **`quran-ios-test`** — no signing. Runs `Quran/ci/build-and-test.sh`
  (unit tests + release compile + screenshots). Use this to catch compile/test
  regressions cheaply. Artifacts: `Quran/build/artifacts/*`.
- **`quran-ios-testflight`** — applies the `quran_app_store` profile +
  `vibeset_distribution` cert, builds a signed IPA with
  `xcode-project build-ipa --project Quran/Quran.xcodeproj --scheme Quran`, and
  publishes to App Store Connect. `submit_to_testflight: false` still uploads the
  build (internal testers get it); it just does not create an external review
  submission.

Both pin `xcode: '26.2'` and `instance_type: mac_mini_m2`. Start them explicitly
from the Codemagic UI or API; there is no automatic trigger.

**Recommended first run:** trigger `quran-ios-test` first. Only once it is green,
run `quran-ios-testflight`.

## 7. Versioning

`MARKETING_VERSION = 1.0.0`, `CURRENT_PROJECT_VERSION = 1` in the pbxproj. Bump
`CURRENT_PROJECT_VERSION` (build number) for every new TestFlight upload;
App Store Connect rejects a duplicate build number.

## 8. Licensing (summary — full text in ATTRIBUTION.md)

- Text: Tanzil Uthmani — free to use **unmodified** + attributed (satisfied:
  stored byte‑verbatim).
- Translation: Pickthall — public domain.
- Tafsir: al‑Jalalayn — public domain.
- Audio: streamed from islamic.network / everyayah.com over HTTPS, never bundled.
- Font: Amiri Quran under SIL OFL 1.1 (embedding permitted; `OFL.txt` shipped).

All credits are also shown in‑app (Settings + every reading screen footer), which
addresses App Store Review Guideline 5.2 (intellectual property).

## 9. v1 scope and deliberate limitations

- Arabic text is rendered ragged‑right (SwiftUI `Text` cannot full‑justify);
  acceptable for v1 and documented.
- Audio sources: islamic.network serves Alafasy / Al‑Husary / Al‑Minshawi at
  128 kbps; Abdul Basit and As‑Sudais stream from everyayah.com only. The player
  tries the cleaner islamic.network source first and falls back automatically.
- No page‑image (mushaf madani) mode, no word‑by‑word, no cloud sync — all
  candidates for later versions.

---

*Built autonomously end‑to‑end. The only actions that require a human are the
one‑time Apple/Codemagic console steps in §5 and pressing "start" on the
Codemagic workflows in §6.*
