#!/usr/bin/env python3
# Build bundled offline JSON for the Quran iOS app from AlQuran Cloud editions.
# Run isolated (untrusted downloaded JSON): python -I transform.py <data_dir> <out_dir>
#
# Text integrity (Tanzil terms): every ayah is stored BYTE-VERBATIM (only a stray
# leading BOM is stripped). The opening Basmala that this edition concatenates into
# ayah 1 of surahs 2..114 (except 9) is NOT removed here; the app lifts it into a
# display-only header at render time. Search normalisation also happens in-app.
import json, os, sys

data_dir, out_dir = sys.argv[1], sys.argv[2]

def load(name):
    with open(os.path.join(data_dir, name), encoding="utf-8") as f:
        return json.load(f)["data"]["surahs"]

def clean(s):
    return s.replace("﻿", "").strip()

uth = load("uthmani.json")
en = load("en_pickthall.json")        # public domain (Pickthall, 1930)
taf = load("ar_jalalayn.json")        # public domain (Tafsir al-Jalalayn)

BASMALA = clean(uth[0]["ayahs"][0]["text"])
assert len(BASMALA.split(" ")) == 4, "basmala is not 4 words"

surahs = []
g = 0
for su in uth:
    n = su["number"]
    ayahs = []
    for ay in su["ayahs"]:
        g += 1
        t = clean(ay["text"])
        assert "﻿" not in t, f"BOM leaked at {n}:{ay['numberInSurah']}"
        ayahs.append({
            "n": ay["numberInSurah"],
            "g": g,                      # global ayah index 1..6236 (islamic.network audio)
            "t": t,                      # verbatim Uthmani
            "j": ay["juz"],
            "p": ay["page"],
            "s": 1 if ay.get("sajda") else 0,
        })
    surahs.append({
        "number": n,
        "name": clean(su["name"]),
        "englishName": su["englishName"],
        "englishNameTranslation": su["englishNameTranslation"],
        "revelationType": su["revelationType"],
        "hasBismillah": n not in (1, 9),
        "page": su["ayahs"][0]["page"],
        "juz": su["ayahs"][0]["juz"],
        "ayahs": ayahs,
    })

assert g == 6236, f"expected 6236 ayahs, got {g}"

quran = {"basmala": BASMALA, "surahs": surahs}

def keyed(src):
    out = {}
    for su in src:
        for ay in su["ayahs"]:
            out["%d:%d" % (su["number"], ay["numberInSurah"])] = clean(ay["text"])
    return out

trans_en = keyed(en)
tafsir_ar = keyed(taf)

def dump(name, obj):
    p = os.path.join(out_dir, name)
    with open(p, "w", encoding="utf-8") as f:
        json.dump(obj, f, ensure_ascii=False, separators=(",", ":"))
    return os.path.getsize(p)

s1 = dump("quran.json", quran)
s2 = dump("translation_en.json", trans_en)
s3 = dump("tafsir_ar.json", tafsir_ar)

# render-time split sanity: 2:1 is verbatim Basmala+body (>4 words); 1:1 is the Basmala
two_one = surahs[1]["ayahs"][0]["t"]
print("surahs:", len(surahs), "ayahs:", g)
print("2:1 word count:", len(two_one.split(" ")), "(>4 so header split works)")
print("1:1 == basmala:", surahs[0]["ayahs"][0]["t"] == BASMALA)
print("9:1 starts with basmala:", surahs[8]["ayahs"][0]["t"].startswith("بِسْمِ"))
print("en_keys:", len(trans_en), "tafsir_keys:", len(tafsir_ar))
print("sizes quran=%d en=%d tafsir=%d" % (s1, s2, s3))
