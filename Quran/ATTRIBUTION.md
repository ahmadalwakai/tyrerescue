# Sources & licences

This app bundles and streams third‑party content. Every item below is either
public domain or distributed under an open licence that permits redistribution.
The same credits are shown inside the app (Settings → المصادر والتراخيص, and a
footer on every reading screen).

## Quran text — Tanzil Uthmani

- **Source:** Tanzil Quran Text (Uthmani), via the AlQuran Cloud API
  (`quran-uthmani`). <https://tanzil.net> · <https://alquran.cloud>
- **Terms:** Tanzil licence — free to use for any purpose **provided the text is
  not modified** and the source is attributed. We honour this literally: each
  ayah is stored **byte‑for‑byte** as delivered (only a stray leading BOM is
  removed). The Basmala is never stripped from storage; it is hidden at render
  time only, as a display header.

## English translation — Pickthall

- **Source:** *The Meaning of the Glorious Koran*, Marmaduke Pickthall (1930),
  edition `en.pickthall` via AlQuran Cloud.
- **Terms:** Public domain.

## Arabic tafsir — Tafsir al‑Jalalayn

- **Source:** Tafsir al‑Jalalayn (Jalal ad‑Din al‑Mahalli & Jalal ad‑Din
  as‑Suyuti), edition `ar.jalalayn` via AlQuran Cloud.
- **Terms:** Public domain (classical work).

## Recitation audio (streamed, not bundled)

- **Primary:** AlQuran Cloud / islamic.network CDN
  (`https://cdn.islamic.network/quran/audio/128/<edition>/<ayah>.mp3`) for the
  reciters published there (Alafasy, Al‑Husary, Al‑Minshawi).
- **Fallback / additional reciters:** everyayah.com
  (`https://everyayah.com/data/<reciter>/<SSSAAA>.mp3`).
- Audio is fetched on demand over HTTPS and optionally cached on device. No audio
  file is redistributed inside the app binary.

## Typeface — Amiri Quran

- **Source:** Amiri Quran (`AmiriQuran-Regular.ttf`), Khaled Hosny et al.
- **Licence:** SIL Open Font License 1.1 — see `Quran/Resources/OFL.txt`. The font
  is embedded, which the OFL permits. "Amiri" is a reserved font name under the OFL.

---

If any rightsholder wishes a change to this attribution, it can be updated in this
file and in the in‑app credits.
