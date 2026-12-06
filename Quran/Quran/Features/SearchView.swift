import SwiftUI

/// Full-text search across the mushaf. Matching ignores diacritics and common
/// orthographic variants (see `ArabicText.normalize`); the stored text is untouched.
struct SearchView: View {
    @Environment(AppSettings.self) private var settings
    private let library = QuranLibrary.shared

    @State private var query = ""
    @State private var results: [Ayah] = []

    var body: some View {
        NavigationStack {
            Group {
                if query.trimmingCharacters(in: .whitespaces).count < 2 {
                    ContentUnavailableView("ابحث في القرآن",
                                           systemImage: "magnifyingglass",
                                           description: Text("اكتب كلمة أو أكثر للبحث في نص المصحف."))
                } else if results.isEmpty {
                    ContentUnavailableView.search(text: query)
                } else {
                    List(results) { ayah in
                        NavigationLink(value: ReaderTarget(surah: ayah.surah, ayah: ayah.number)) {
                            SearchResultRow(ayah: ayah)
                        }
                    }
                    .listStyle(.plain)
                }
            }
            .navigationTitle("بحث")
            .navigationDestination(for: ReaderTarget.self) { target in
                ReaderView(surahNumber: target.surah, initialAyah: target.ayah)
            }
            .searchable(text: $query, placement: .navigationBarDrawer(displayMode: .always),
                        prompt: "ابحث في نص المصحف")
            .onChange(of: query) { _, newValue in
                results = library.search(newValue)
            }
        }
    }
}

private struct SearchResultRow: View {
    let ayah: Ayah
    private let library = QuranLibrary.shared

    var body: some View {
        let surah = library.surah(ayah.surah)
        VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 8) {
                AyahNumberBadge(number: ayah.number, size: 26)
                Text(surah?.name ?? "")
                    .font(.custom(FontLoader.arabic, size: 18, relativeTo: .headline))
                Spacer()
                Text("\(ArabicText.digits(ayah.surah)):\(ArabicText.digits(ayah.number))")
                    .font(.caption2).foregroundStyle(.secondary)
            }
            Text(surah.map { library.displayBody(ayah, in: $0) } ?? ayah.text)
                .font(.custom(FontLoader.arabic, size: 20, relativeTo: .body))
                .lineLimit(2)
                .frame(maxWidth: .infinity, alignment: .leading)
        }
        .padding(.vertical, 4)
    }
}
