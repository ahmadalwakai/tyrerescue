import Foundation

/// Where a surah was revealed.
enum Revelation: String, Codable, Sendable {
    case meccan = "Meccan"
    case medinan = "Medinan"

    var arabicName: String { self == .meccan ? "مكية" : "مدنية" }
    var englishName: String { self == .meccan ? "Meccan" : "Medinan" }
    var systemImage: String { self == .meccan ? "building.columns" : "building.2" }
}

/// A single verse. `text` is the verbatim Uthmani body; for surahs other than
/// Al-Faatiha and At-Tawbah the opening Basmala is carried on the surah instead
/// (see `Surah.hasBismillah`) so it is never shown twice.
struct Ayah: Identifiable, Hashable, Sendable {
    let surah: Int
    let number: Int        // number within the surah (1-based)
    let globalNumber: Int  // position in the whole mushaf, 1...6236 (islamic.network audio)
    let text: String
    let juz: Int
    let page: Int
    let sajda: Bool

    var id: String { "\(surah):\(number)" }
    var ref: AyahRef { AyahRef(surah: surah, ayah: number) }
}

/// A stable, codable pointer to a verse. Used for bookmarks, last-read and audio.
struct AyahRef: Hashable, Codable, Sendable, CustomStringConvertible {
    let surah: Int
    let ayah: Int

    var key: String { "\(surah):\(ayah)" }
    var description: String { key }
}

struct Surah: Identifiable, Hashable, Sendable {
    let number: Int
    let name: String                     // Arabic name (Uthmani)
    let englishName: String
    let englishNameTranslation: String
    let revelation: Revelation
    /// True when a standalone Basmala header should be drawn above ayah 1
    /// (every surah except Al-Faatiha #1, where it is ayah 1, and At-Tawbah #9).
    let hasBismillah: Bool
    let page: Int
    let juz: Int
    let ayahs: [Ayah]

    var id: Int { number }
    var ayahCount: Int { ayahs.count }

    func ayah(_ number: Int) -> Ayah? { ayahs.first { $0.number == number } }
}
