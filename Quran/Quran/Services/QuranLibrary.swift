import Foundation

/// Loads the bundled offline Quran (Uthmani text, English translation, Arabic
/// tafsir) once and serves lookups, navigation and search. Immutable after init,
/// so it is safe to read from any context.
final class QuranLibrary {
    static let shared = QuranLibrary()

    let basmala: String
    let surahs: [Surah]

    private let surahByNumber: [Int: Surah]
    private let translationEN: [String: String]
    private let tafsirAR: [String: String]
    private let searchIndex: [(ref: AyahRef, text: String)]

    private init() {
        let file: QuranFile = QuranLibrary.decode("quran")
        basmala = file.basmala
        surahs = file.surahs.map { dto in
            let n = dto.number
            let ayahs = dto.ayahs.map {
                Ayah(surah: n, number: $0.n, globalNumber: $0.g,
                     text: $0.t, juz: $0.j, page: $0.p, sajda: $0.s == 1)
            }
            return Surah(number: n,
                         name: dto.name,
                         englishName: dto.englishName,
                         englishNameTranslation: dto.englishNameTranslation,
                         revelation: Revelation(rawValue: dto.revelationType) ?? .meccan,
                         hasBismillah: dto.hasBismillah,
                         page: dto.page,
                         juz: dto.juz,
                         ayahs: ayahs)
        }
        surahByNumber = Dictionary(uniqueKeysWithValues: surahs.map { ($0.number, $0) })
        translationEN = QuranLibrary.decode("translation_en")
        tafsirAR = QuranLibrary.decode("tafsir_ar")
        searchIndex = surahs.flatMap { surah in
            surah.ayahs.map { (ref: $0.ref, text: ArabicText.normalize($0.text)) }
        }
    }

    // MARK: Lookups

    func surah(_ number: Int) -> Surah? { surahByNumber[number] }

    func ayah(_ ref: AyahRef) -> Ayah? { surahByNumber[ref.surah]?.ayah(ref.ayah) }

    func translation(_ ref: AyahRef) -> String? { translationEN[ref.key] }

    func tafsir(_ ref: AyahRef) -> String? { tafsirAR[ref.key] }

    /// The ayah text exactly as stored (Tanzil Uthmani, byte-verbatim). For ayah 1
    /// of surahs that carry it the Basmala is already part of this string — copy and
    /// share use it unchanged so the shared text matches the mushaf.
    func fullText(_ ref: AyahRef) -> String? {
        ayah(ref)?.text
    }

    /// The body to render for an ayah inside a surah. For ayah 1 of surahs that
    /// carry the Basmala, the leading Basmala is lifted out (the reader draws it as
    /// a separate header) so it is never shown twice. The stored text is never
    /// mutated — this returns a display-only slice.
    func displayBody(_ ayah: Ayah, in surah: Surah) -> String {
        guard surah.hasBismillah, ayah.number == 1 else { return ayah.text }
        let prefix = basmala + " "
        if ayah.text.hasPrefix(prefix) {
            return String(ayah.text.dropFirst(prefix.count))
        }
        // Fallback: the Basmala is always four words; drop them.
        let parts = ayah.text.split(separator: " ", maxSplits: 4, omittingEmptySubsequences: false)
        return parts.count > 4 ? String(parts[4]) : ayah.text
    }

    // MARK: Navigation

    func firstAyah(ofJuz juz: Int) -> AyahRef? {
        for s in surahs { for a in s.ayahs where a.juz == juz { return a.ref } }
        return nil
    }

    func surahs(inJuz juz: Int) -> [Surah] {
        surahs.filter { s in s.ayahs.contains { $0.juz == juz } }
    }

    // MARK: Search

    func search(_ query: String, limit: Int = 150) -> [Ayah] {
        let q = ArabicText.normalize(query).trimmingCharacters(in: .whitespacesAndNewlines)
        guard q.count >= 2 else { return [] }
        var results: [Ayah] = []
        for entry in searchIndex where entry.text.contains(q) {
            if let a = ayah(entry.ref) {
                results.append(a)
                if results.count >= limit { break }
            }
        }
        return results
    }

    // MARK: Decoding

    private static func decode<T: Decodable>(_ resource: String) -> T {
        guard let url = Bundle.main.url(forResource: resource, withExtension: "json"),
              let data = try? Data(contentsOf: url) else {
            fatalError("Missing bundled resource \(resource).json")
        }
        do {
            return try JSONDecoder().decode(T.self, from: data)
        } catch {
            fatalError("Failed to decode \(resource).json: \(error)")
        }
    }
}

// MARK: - Bundled JSON shape (produced by scripts/transform.py)

private struct QuranFile: Decodable {
    let basmala: String
    let surahs: [SurahDTO]
}

private struct SurahDTO: Decodable {
    let number: Int
    let name: String
    let englishName: String
    let englishNameTranslation: String
    let revelationType: String
    let hasBismillah: Bool
    let page: Int
    let juz: Int
    let ayahs: [AyahDTO]
}

private struct AyahDTO: Decodable {
    let n: Int
    let g: Int
    let t: String
    let j: Int
    let p: Int
    let s: Int
}
