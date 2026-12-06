import SwiftUI
import UIKit

/// The reading surface for one surah: verbatim Uthmani text with the authentic
/// end-of-ayah markers, an optional Basmala header, optional translation/tafsir,
/// and tap-to-listen that highlights and follows the current ayah.
struct ReaderView: View {
    let surahNumber: Int
    let initialAyah: Int

    @Environment(AppSettings.self) private var settings
    @Environment(AudioPlayer.self) private var player
    @Environment(BookmarkStore.self) private var bookmarks

    private let library = QuranLibrary.shared

    private var surah: Surah? { library.surah(surahNumber) }
    private var palette: ThemePalette { settings.theme.palette }

    var body: some View {
        Group {
            if let surah {
                content(surah)
            } else {
                ContentUnavailableView("تعذّر فتح السورة", systemImage: "book.closed")
            }
        }
        .background(palette.paper.ignoresSafeArea())
    }

    private func content(_ surah: Surah) -> some View {
        ScrollViewReader { proxy in
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 0) {
                    SurahHeader(surah: surah, onPlay: { playFrom(surah, surah.ayahs[0]) })

                    if surah.hasBismillah {
                        BasmalaHeader(text: library.basmala, fontSize: settings.arabicFontSize)
                            .padding(.bottom, 8)
                    }

                    ForEach(surah.ayahs) { ayah in
                        AyahRowView(
                            surah: surah,
                            ayah: ayah,
                            isPlaying: player.current == ayah.ref,
                            onTap: { playFrom(surah, ayah) }
                        )
                        .id(ayah.number)
                        // Track the reading position as ayat scroll past, so
                        // "continue reading" works even without playing audio.
                        .onAppear { settings.rememberPosition(ayah.ref) }
                        Divider().background(palette.hairline)
                    }

                    SourceFooter()
                }
                .padding(.horizontal, 18)
                .padding(.bottom, 120)
            }
            .task {
                if initialAyah > 1 {
                    proxy.scrollTo(initialAyah, anchor: .center)
                }
            }
            .onChange(of: player.current) { _, newValue in
                guard let ref = newValue, ref.surah == surahNumber else { return }
                // Follow the recitation without competing animation.
                proxy.scrollTo(ref.ayah, anchor: .center)
            }
        }
        .navigationTitle(surah.name)
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .topBarTrailing) {
                Menu {
                    Picker("الترجمة والتفسير", selection: translationBinding) {
                        ForEach(TranslationMode.allCases) { Text($0.label).tag($0) }
                    }
                    Divider()
                    Button {
                        settings.fontScale = min(settings.fontScale + 0.1, 1.8)
                    } label: { Label("تكبير الخط", systemImage: "textformat.size.larger") }
                    Button {
                        settings.fontScale = max(settings.fontScale - 0.1, 0.8)
                    } label: { Label("تصغير الخط", systemImage: "textformat.size.smaller") }
                } label: {
                    Image(systemName: "textformat")
                }
            }
        }
        .onAppear { UIApplication.shared.isIdleTimerDisabled = settings.keepAwake }
        .onDisappear { UIApplication.shared.isIdleTimerDisabled = player.isPlaying }
    }

    private var translationBinding: Binding<TranslationMode> {
        Binding(get: { settings.translation }, set: { settings.translation = $0 })
    }

    private func playFrom(_ surah: Surah, _ ayah: Ayah) {
        player.toggle(surah: surah, ayah: ayah)
    }
}

// MARK: - Surah header

private struct SurahHeader: View {
    @Environment(AppSettings.self) private var settings
    let surah: Surah
    let onPlay: () -> Void

    var body: some View {
        VStack(spacing: 6) {
            Text(surah.name)
                .font(.custom(FontLoader.arabic, size: 34, relativeTo: .largeTitle))
            Text("\(surah.englishName) — \(surah.englishNameTranslation)")
                .font(.subheadline).foregroundStyle(.secondary)
            Text("\(surah.revelation.arabicName) · \(ArabicText.digits(surah.ayahCount)) آية")
                .font(.caption).foregroundStyle(.secondary)
            Button(action: onPlay) {
                Label("تشغيل السورة", systemImage: "play.circle.fill")
                    .font(.callout.weight(.semibold))
            }
            .buttonStyle(.bordered)
            .padding(.top, 4)
        }
        .frame(maxWidth: .infinity)
        .padding(.vertical, 16)
    }
}

// MARK: - Basmala

private struct BasmalaHeader: View {
    let text: String
    let fontSize: CGFloat

    var body: some View {
        Text(text)
            .font(.custom(FontLoader.arabic, size: fontSize * 1.05, relativeTo: .title2))
            .frame(maxWidth: .infinity, alignment: .center)
            .multilineTextAlignment(.center)
            .padding(.vertical, 6)
    }
}

// MARK: - Source attribution footer

private struct SourceFooter: View {
    var body: some View {
        VStack(spacing: 4) {
            Text("النص: مصحف تنزيل (عثماني) · التلاوة: alquran.cloud / everyayah.com")
            Text("الترجمة: Pickthall · التفسير: الجلالين")
        }
        .font(.caption2)
        .foregroundStyle(.secondary)
        .multilineTextAlignment(.center)
        .frame(maxWidth: .infinity)
        .padding(.top, 24)
    }
}
