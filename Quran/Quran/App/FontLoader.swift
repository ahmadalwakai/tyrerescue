import CoreText
import Foundation

/// Registers the bundled Amiri Quran font with Core Text at launch. The font is
/// also listed under UIAppFonts in Info.plist; registering here as well means the
/// PostScript name "AmiriQuran-Regular" resolves even if the plist key is missed.
enum FontLoader {
    /// PostScript name used with `Font.custom(_:size:)`.
    static let arabic = "AmiriQuran-Regular"

    static func registerFonts() {
        guard let url = Bundle.main.url(forResource: "AmiriQuran-Regular", withExtension: "ttf") else {
            return
        }
        CTFontManagerRegisterFontsForURL(url as CFURL, .process, nil)
    }
}
