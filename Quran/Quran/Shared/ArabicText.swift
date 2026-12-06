import Foundation

/// Arabic text helpers. Display and search both route through here so the stored
/// Quranic text is never mutated — normalisation is applied only to search copies.
enum ArabicText {

    private static let eastern: [Character: Character] = [
        "0": "٠", "1": "١", "2": "٢", "3": "٣", "4": "٤",
        "5": "٥", "6": "٦", "7": "٧", "8": "٨", "9": "٩",
    ]

    /// Eastern Arabic-Indic digits, e.g. 255 -> "٢٥٥".
    static func digits(_ value: Int) -> String {
        String(String(value).map { eastern[$0] ?? $0 })
    }

    /// Diacritic- and orthography-insensitive form for searching only.
    /// Strips harakat, tatweel and Quranic annotation marks and folds
    /// alef / ya / hamza / ta-marbuta variants.
    static func normalize(_ s: String) -> String {
        var out = String.UnicodeScalarView()
        out.reserveCapacity(s.unicodeScalars.count)
        for scalar in s.unicodeScalars {
            let v = scalar.value
            // tashkeel, superscript alef, tatweel, Quranic annotation signs, marks, BOM, bidi
            if (0x064B...0x0652).contains(v) || v == 0x0670 || v == 0x0640
                || (0x06D6...0x06ED).contains(v)
                || v == 0x0653 || v == 0x0654 || v == 0x0655
                || v == 0x200F || v == 0x200E || v == 0xFEFF {
                continue
            }
            switch v {
            case 0x0623, 0x0625, 0x0622, 0x0671:          // أ إ آ ٱ -> ا
                out.append("\u{0627}")
            case 0x0649:                                   // ى -> ي
                out.append("\u{064A}")
            case 0x0629:                                   // ة -> ه
                out.append("\u{0647}")
            case 0x0624:                                   // ؤ -> و
                out.append("\u{0648}")
            case 0x0626:                                   // ئ -> ي
                out.append("\u{064A}")
            default:
                out.append(scalar)
            }
        }
        return String(out)
    }
}
