import SwiftUI
import UIKit

/// One ayah: the verbatim Arabic body with the authentic end-of-ayah marker
/// (U+06DD + digits, rendered ornately by the Amiri Quran font), plus the chosen
/// translation or tafsir, a playing highlight, and a long-press action menu.
struct AyahRowView: View {
    @Environment(AppSettings.self) private var settings
    @Environment(AudioPlayer.self) private var player
    @Environment(BookmarkStore.self) private var bookmarks

    let surah: Surah
    let ayah: Ayah
    let isPlaying: Bool
    let onTap: () -> Void

    private let library = QuranLibrary.shared
    private var palette: ThemePalette { settings.theme.palette }

    /// Arabic body with the end-of-ayah ornament appended inline so it wraps with
    /// the text. The Basmala is lifted to a header for ayah 1, so it is dropped here.
    private var arabicLine: String {
        let body = library.displayBody(ayah, in: surah)
        return body + " \u{06DD}" + ArabicText.digits(ayah.number)
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(alignment: .top, spacing: 8) {
                if isPlaying {
                    Image(systemName: player.isPlaying ? "speaker.wave.2.fill" : "pause.fill")
                        .font(.caption)
                        .foregroundStyle(Color.accentColor)
                        .padding(.top, 8)
                }
                Text(arabicLine)
                    .font(.custom(FontLoader.arabic, size: settings.arabicFontSize, relativeTo: .body))
                    .foregroundStyle(palette.ink)
                    .lineSpacing(settings.arabicFontSize * 0.55)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }

            if settings.translation == .english, let t = library.translation(ayah.ref) {
                Text(t)
                    .font(.callout)
                    .foregroundStyle(palette.secondaryInk)
                    .environment(\.layoutDirection, .leftToRight)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }

            if settings.translation == .tafsir, let t = library.tafsir(ayah.ref) {
                Text(t)
                    .font(.custom(FontLoader.arabic, size: settings.arabicFontSize * 0.72, relativeTo: .callout))
                    .foregroundStyle(palette.secondaryInk)
                    .lineSpacing(settings.arabicFontSize * 0.28)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
        }
        .padding(.vertical, 12)
        .background(isPlaying ? Color.accentColor.opacity(0.10) : .clear)
        .clipShape(RoundedRectangle(cornerRadius: 10))
        .contentShape(Rectangle())
        .onTapGesture(perform: onTap)
        .contextMenu {
            Button(action: onTap) {
                Label(isPlaying && player.isPlaying ? "إيقاف مؤقت" : "استماع", systemImage: "play.fill")
            }
            Button {
                bookmarks.toggle(ayah.ref)
            } label: {
                Label(bookmarks.isBookmarked(ayah.ref) ? "إزالة الإشارة" : "إضافة إشارة مرجعية",
                      systemImage: bookmarks.isBookmarked(ayah.ref) ? "bookmark.slash" : "bookmark")
            }
            Button {
                UIPasteboard.general.string = shareText
            } label: { Label("نسخ", systemImage: "doc.on.doc") }
            ShareLink(item: shareText) { Label("مشاركة", systemImage: "square.and.arrow.up") }
        }
    }

    private var shareText: String {
        let verbatim = library.fullText(ayah.ref) ?? ayah.text
        return "\(verbatim)\n﴿\(surah.name) : \(ArabicText.digits(ayah.number))﴾"
    }
}
