import SwiftUI

/// Compact now-playing bar floating above the tab bar. Tapping it opens the sheet.
struct MiniPlayerBar: View {
    @Environment(AudioPlayer.self) private var player
    @Environment(AppSettings.self) private var settings
    let onExpand: () -> Void

    var body: some View {
        HStack(spacing: 12) {
            Button(action: onExpand) {
                HStack(spacing: 10) {
                    Image(systemName: "waveform")
                        .foregroundStyle(Color.accentColor)
                    VStack(alignment: .leading, spacing: 1) {
                        Text(title).font(.subheadline.weight(.semibold)).lineLimit(1)
                        Text(subtitle).font(.caption2).foregroundStyle(.secondary).lineLimit(1)
                    }
                    Spacer(minLength: 0)
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)

            if player.isLoading {
                ProgressView()
            } else {
                Button { player.isPlaying ? player.pause() : player.resume() } label: {
                    Image(systemName: player.isPlaying ? "pause.fill" : "play.fill")
                        .font(.title3)
                }
            }
            Button { player.stop() } label: {
                Image(systemName: "xmark").font(.footnote.weight(.bold)).foregroundStyle(.secondary)
            }
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 10)
        .background(.regularMaterial, in: RoundedRectangle(cornerRadius: 16))
        .shadow(color: .black.opacity(0.12), radius: 8, y: 2)
    }

    private var title: String {
        guard let ref = player.current else { return "" }
        return QuranLibrary.shared.surah(ref.surah)?.name ?? ""
    }

    private var subtitle: String {
        guard let ref = player.current else { return "" }
        return "آية \(ArabicText.digits(ref.ayah)) · \(settings.reciter.arabicName)"
    }
}

/// Expanded transport controls.
struct PlayerSheet: View {
    @Environment(AudioPlayer.self) private var player
    @Environment(AppSettings.self) private var settings
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        @Bindable var player = player
        @Bindable var settings = settings
        NavigationStack {
            VStack(spacing: 28) {
                Spacer()

                AyahNumberBadge(number: player.current?.ayah ?? 1, size: 96)

                VStack(spacing: 6) {
                    Text(surahName)
                        .font(.custom(FontLoader.arabic, size: 30, relativeTo: .title))
                    Text(settings.reciter.arabicName)
                        .font(.subheadline).foregroundStyle(.secondary)
                }

                HStack(spacing: 44) {
                    Button { player.playPrevious() } label: {
                        Image(systemName: "backward.fill").font(.title2)
                    }
                    if player.isLoading {
                        ProgressView().frame(width: 64, height: 64)
                    } else {
                        Button { player.isPlaying ? player.pause() : player.resume() } label: {
                            Image(systemName: player.isPlaying ? "pause.circle.fill" : "play.circle.fill")
                                .font(.system(size: 64))
                        }
                    }
                    Button { player.playNext() } label: {
                        Image(systemName: "forward.fill").font(.title2)
                    }
                }
                .tint(Color.accentColor)

                VStack(spacing: 14) {
                    Toggle("تكرار الآية", isOn: $player.repeatOne)
                    Toggle("تشغيل متواصل", isOn: $settings.continuousPlay)
                }
                .padding(.horizontal, 40)

                if let error = player.lastError {
                    Text(error).font(.footnote).foregroundStyle(.red).multilineTextAlignment(.center)
                }

                Spacer()
            }
            .padding()
            .navigationTitle("الاستماع")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Button("تم") { dismiss() }
                }
                ToolbarItem(placement: .topBarLeading) {
                    Button(role: .destructive) { player.stop(); dismiss() } label: {
                        Image(systemName: "stop.fill")
                    }
                }
            }
            .presentationDetents([.medium, .large])
            .onChange(of: player.current) { _, newValue in
                // When playback ends (stop clears current), close the sheet rather
                // than leaving inert transport controls behind.
                if newValue == nil { dismiss() }
            }
        }
    }

    private var surahName: String {
        guard let ref = player.current else { return "" }
        return QuranLibrary.shared.surah(ref.surah)?.name ?? ""
    }
}
