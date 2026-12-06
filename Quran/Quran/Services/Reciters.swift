import Foundation

struct Reciter: Identifiable, Hashable, Sendable {
    let id: String              // everyayah.com folder name (stable settings key)
    let arabicName: String
    let englishName: String
    /// alquran.cloud / islamic.network edition identifier when the reciter is
    /// published there at 128 kbps, else nil. Used as the preferred (cleaner,
    /// attributed) audio source; everyayah.com is the fallback.
    let islamicEdition: String?
}

enum Reciters {
    /// Reciters with complete (6236 ayah) coverage. `islamicEdition` is set only
    /// where cdn.islamic.network serves the reciter at /128/ (verified 2026-12);
    /// the others stream from everyayah.com only.
    static let all: [Reciter] = [
        Reciter(id: "Alafasy_128kbps",
                arabicName: "مشاري راشد العفاسي", englishName: "Mishary Rashid Alafasy",
                islamicEdition: "ar.alafasy"),
        Reciter(id: "Husary_128kbps",
                arabicName: "محمود خليل الحصري", englishName: "Mahmoud Khalil Al-Husary",
                islamicEdition: "ar.husary"),
        Reciter(id: "Minshawy_Murattal_128kbps",
                arabicName: "محمد صديق المنشاوي (مرتل)", englishName: "Al-Minshawi (Murattal)",
                islamicEdition: "ar.minshawi"),
        Reciter(id: "Abdul_Basit_Murattal_192kbps",
                arabicName: "عبد الباسط عبد الصمد (مرتل)", englishName: "Abdul Basit (Murattal)",
                islamicEdition: nil),
        Reciter(id: "Abdurrahmaan_As-Sudais_192kbps",
                arabicName: "عبد الرحمن السديس", englishName: "Abdul Rahman Al-Sudais",
                islamicEdition: nil),
    ]

    static let `default` = all[0]

    static func find(_ id: String) -> Reciter { all.first { $0.id == id } ?? `default` }

    /// Ordered audio sources for one ayah. The player tries each in turn until one
    /// reaches a playable state: the attributed islamic.network CDN first where the
    /// reciter is published there, then everyayah.com. Both are HTTPS.
    static func audioCandidates(reciter: Reciter, ayah: Ayah) -> [URL] {
        var urls: [URL] = []
        if let edition = reciter.islamicEdition,
           let u = URL(string: "https://cdn.islamic.network/quran/audio/128/\(edition)/\(ayah.globalNumber).mp3") {
            urls.append(u)
        }
        let file = String(format: "%03d%03d", ayah.surah, ayah.number)
        if let u = URL(string: "https://everyayah.com/data/\(reciter.id)/\(file).mp3") {
            urls.append(u)
        }
        return urls
    }

    /// The single preferred download URL (used for offline caching).
    static func downloadURL(reciter: Reciter, ayah: Ayah) -> URL? {
        audioCandidates(reciter: reciter, ayah: ayah).first
    }
}
