import SwiftUI

/// A target for the reader: a surah plus the ayah to reveal first.
struct ReaderTarget: Hashable {
    let surah: Int
    let ayah: Int
}

/// Browse all 114 surahs (or jump by juz) and continue from the last read ayah.
struct SurahListView: View {
    @Environment(AppSettings.self) private var settings
    private let library = QuranLibrary.shared

    @State private var query = ""
    @State private var mode: BrowseMode = .surah

    enum BrowseMode: String, CaseIterable, Identifiable {
        case surah, juz
        var id: String { rawValue }
        var label: String { self == .surah ? "السور" : "الأجزاء" }
    }

    var body: some View {
        NavigationStack {
            List {
                if query.isEmpty, let last = lastReadSurah {
                    Section {
                        NavigationLink(value: ReaderTarget(surah: settings.lastSurah, ayah: settings.lastAyah)) {
                            Label {
                                VStack(alignment: .leading, spacing: 2) {
                                    Text("متابعة القراءة").font(.subheadline.weight(.semibold))
                                    Text("\(last.name) • آية \(ArabicText.digits(settings.lastAyah))")
                                        .font(.caption).foregroundStyle(.secondary)
                                }
                            } icon: {
                                Image(systemName: "book.pages").foregroundStyle(Color.accentColor)
                            }
                        }
                    }
                }

                switch mode {
                case .surah:
                    Section {
                        ForEach(filteredSurahs) { surah in
                            NavigationLink(value: ReaderTarget(surah: surah.number, ayah: 1)) {
                                SurahRow(surah: surah)
                            }
                        }
                    }
                case .juz:
                    ForEach(1...30, id: \.self) { juz in
                        Section("الجزء \(ArabicText.digits(juz))") {
                            ForEach(library.surahs(inJuz: juz)) { surah in
                                NavigationLink(value: ReaderTarget(surah: surah.number,
                                                                   ayah: firstAyah(of: surah, inJuz: juz))) {
                                    SurahRow(surah: surah)
                                }
                            }
                        }
                    }
                }
            }
            .listStyle(.insetGrouped)
            .navigationTitle("القرآن الكريم")
            .navigationDestination(for: ReaderTarget.self) { target in
                ReaderView(surahNumber: target.surah, initialAyah: target.ayah)
            }
            .searchable(text: $query, prompt: "ابحث عن سورة")
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    Picker("", selection: $mode) {
                        ForEach(BrowseMode.allCases) { Text($0.label).tag($0) }
                    }
                    .pickerStyle(.segmented)
                    .labelsHidden()
                }
            }
        }
    }

    private var lastReadSurah: Surah? { library.surah(settings.lastSurah) }

    private var filteredSurahs: [Surah] {
        let q = query.trimmingCharacters(in: .whitespaces)
        guard !q.isEmpty else { return library.surahs }
        let nq = ArabicText.normalize(q).lowercased()
        return library.surahs.filter { s in
            ArabicText.normalize(s.name).lowercased().contains(nq)
                || s.englishName.lowercased().contains(nq)
                || s.englishNameTranslation.lowercased().contains(nq)
                || "\(s.number)" == q
                || ArabicText.digits(s.number) == q
        }
    }

    private func firstAyah(of surah: Surah, inJuz juz: Int) -> Int {
        surah.ayahs.first { $0.juz == juz }?.number ?? 1
    }
}

private struct SurahRow: View {
    let surah: Surah

    var body: some View {
        HStack(spacing: 14) {
            AyahNumberBadge(number: surah.number, size: 34)
            VStack(alignment: .leading, spacing: 2) {
                Text(surah.name)
                    .font(.custom(FontLoader.arabic, size: 22, relativeTo: .title3))
                Text("\(surah.englishName) · \(surah.revelation.arabicName) · \(ArabicText.digits(surah.ayahCount)) آية")
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }
            Spacer()
        }
        .padding(.vertical, 4)
    }
}
