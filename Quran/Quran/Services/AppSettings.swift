import Observation
import SwiftUI

enum TranslationMode: String, CaseIterable, Identifiable, Sendable {
    case none, english, tafsir

    var id: String { rawValue }

    var label: String {
        switch self {
        case .none: return "بدون"
        case .english: return "ترجمة (Pickthall)"
        case .tafsir: return "تفسير الجلالين"
        }
    }
}

/// User preferences, persisted in UserDefaults. Observed with iOS 17 Observation.
@Observable
@MainActor
final class AppSettings {
    var reciterID: String { didSet { store.set(reciterID, forKey: Keys.reciter) } }
    var fontScale: Double { didSet { store.set(fontScale, forKey: Keys.fontScale) } }
    var themeRaw: String { didSet { store.set(themeRaw, forKey: Keys.theme) } }
    var translationRaw: String { didSet { store.set(translationRaw, forKey: Keys.translation) } }
    var keepAwake: Bool { didSet { store.set(keepAwake, forKey: Keys.keepAwake) } }
    var continuousPlay: Bool { didSet { store.set(continuousPlay, forKey: Keys.continuousPlay) } }
    var playbackRate: Double { didSet { store.set(playbackRate, forKey: Keys.playbackRate) } }
    var lastSurah: Int { didSet { store.set(lastSurah, forKey: Keys.lastSurah) } }
    var lastAyah: Int { didSet { store.set(lastAyah, forKey: Keys.lastAyah) } }

    @ObservationIgnored private let store = UserDefaults.standard

    init() {
        let d = UserDefaults.standard
        reciterID = d.string(forKey: Keys.reciter) ?? Reciters.default.id
        fontScale = (d.object(forKey: Keys.fontScale) as? Double) ?? 1.0
        themeRaw = d.string(forKey: Keys.theme) ?? ReadingTheme.system.rawValue
        translationRaw = d.string(forKey: Keys.translation) ?? TranslationMode.none.rawValue
        keepAwake = (d.object(forKey: Keys.keepAwake) as? Bool) ?? false
        continuousPlay = (d.object(forKey: Keys.continuousPlay) as? Bool) ?? true
        playbackRate = (d.object(forKey: Keys.playbackRate) as? Double) ?? 1.0
        lastSurah = (d.object(forKey: Keys.lastSurah) as? Int) ?? 1
        lastAyah = (d.object(forKey: Keys.lastAyah) as? Int) ?? 1
    }

    var reciter: Reciter { Reciters.find(reciterID) }

    var theme: ReadingTheme {
        get { ReadingTheme(rawValue: themeRaw) ?? .system }
        set { themeRaw = newValue.rawValue }
    }

    var translation: TranslationMode {
        get { TranslationMode(rawValue: translationRaw) ?? .none }
        set { translationRaw = newValue.rawValue }
    }

    /// Point size for the Arabic reading font at the current scale.
    var arabicFontSize: CGFloat { 26 * CGFloat(fontScale) }

    func rememberPosition(_ ref: AyahRef) {
        lastSurah = ref.surah
        lastAyah = ref.ayah
    }

    private enum Keys {
        static let reciter = "reciterID"
        static let fontScale = "fontScale"
        static let theme = "theme"
        static let translation = "translationMode"
        static let keepAwake = "keepAwake"
        static let continuousPlay = "continuousPlay"
        static let playbackRate = "playbackRate"
        static let lastSurah = "lastSurah"
        static let lastAyah = "lastAyah"
    }
}
