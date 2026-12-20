# القرآن — Quran iOS app

A native SwiftUI app to **read, listen to, and browse** the Holy Quran. No
accounts, no tracking, no database — the full mushaf ships inside the app and
works offline; only recitation audio streams on demand.

## Features

- **Read** the complete Uthmani text (114 surahs, 6,236 ayat), stored byte‑verbatim.
- **Listen** ayah‑by‑ayah with 5 reciters, continuous play, repeat‑one, adjustable
  speed, lock‑screen / Control Center transport, and background audio.
- **Browse** by surah or by juz; continue from the last ayah you read.
- **Search** the whole mushaf (diacritic‑ and spelling‑insensitive).
- **Translation / tafsir** toggle: Pickthall (English) and Tafsir al‑Jalalayn (Arabic).
- **Bookmarks**, four reading themes (auto / light / sepia / dark), font scaling,
  and the authentic Amiri Quran typeface with ornamental end‑of‑ayah markers.
- Fully **right‑to‑left**, Arabic‑first UI.

## Architecture

| Layer | Files |
| --- | --- |
| Models | `Quran/Models/Models.swift` |
| Data | `Quran/Services/QuranLibrary.swift` (loads bundled JSON once, immutable) |
| Audio | `Quran/Services/AudioPlayer.swift` (single `AVPlayer`, main‑actor isolated) |
| State | `AppSettings`, `BookmarkStore`, `AudioDownloads` (iOS 17 `@Observable`) |
| UI | `Quran/Features/*` — tabs: Surahs, Search, Bookmarks, Settings + mini‑player |
| Shared | `ArabicText` (digits + search normalisation), `Theme`, `AyahNumberBadge`, `FontLoader` |

The bundled data in `Quran/Resources/` is generated from the AlQuran Cloud
editions — see **ATTRIBUTION.md**. Text is never mutated at runtime: the Basmala
that the source concatenates into ayah 1 of most surahs is lifted into a
display‑only header (`QuranLibrary.displayBody`), and search normalisation runs on
throwaway copies only.

## Requirements

- Xcode 26.2, iOS 17.0+ deployment target, Swift 5 language mode.
- No Swift package or CocoaPods dependencies.

## Build

The project is hand‑authored with a synchronized file‑system group (objectVersion
77), so new files under `Quran/Quran/` are bundled automatically — no pbxproj
editing needed.

```bash
# from the Quran/ app root (macOS, Xcode 26.2)
bash ci/build-and-test.sh      # simulator tests + release build + screenshots
```

CI / TestFlight run on Codemagic — see **../codemagic.yaml** workflows
`quran-ios-test` and `quran-ios-testflight`, and the one‑time setup in
`Quran-iOS-Build-and-Deploy.md`.
