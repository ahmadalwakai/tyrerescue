import SwiftUI

enum ReadingTheme: String, CaseIterable, Identifiable, Sendable {
    case system, light, sepia, dark

    var id: String { rawValue }

    var label: String {
        switch self {
        case .system: return "تلقائي"
        case .light: return "فاتح"
        case .sepia: return "ورقي"
        case .dark: return "داكن"
        }
    }

    /// nil lets the system decide; sepia renders in light mode with a warm paper.
    var colorScheme: ColorScheme? {
        switch self {
        case .system: return nil
        case .light, .sepia: return .light
        case .dark: return .dark
        }
    }

    var palette: ThemePalette {
        switch self {
        case .sepia:
            return ThemePalette(
                paper: Color(red: 0.96, green: 0.93, blue: 0.84),
                ink: Color(red: 0.24, green: 0.19, blue: 0.11),
                secondaryInk: Color(red: 0.45, green: 0.37, blue: 0.24),
                hairline: Color(red: 0.82, green: 0.76, blue: 0.62))
        default:
            return ThemePalette(
                paper: Color(.systemBackground),
                ink: Color(.label),
                secondaryInk: Color(.secondaryLabel),
                hairline: Color(.separator))
        }
    }
}

struct ThemePalette {
    let paper: Color
    let ink: Color
    let secondaryInk: Color
    let hairline: Color
}
