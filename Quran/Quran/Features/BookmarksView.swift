import SwiftUI

/// Saved ayahs, newest grouping by surah order, with swipe-to-remove.
struct BookmarksView: View {
    @Environment(BookmarkStore.self) private var bookmarks
    private let library = QuranLibrary.shared

    var body: some View {
        NavigationStack {
            Group {
                if bookmarks.bookmarks.isEmpty {
                    ContentUnavailableView("لا توجد إشارات مرجعية",
                                           systemImage: "bookmark",
                                           description: Text("اضغط مطوّلاً على أي آية لإضافتها هنا."))
                } else {
                    List {
                        ForEach(bookmarks.bookmarks) { bookmark in
                            NavigationLink(value: ReaderTarget(surah: bookmark.surah, ayah: bookmark.ayah)) {
                                BookmarkRow(bookmark: bookmark)
                            }
                        }
                        .onDelete { bookmarks.remove(atOffsets: $0) }
                    }
                    .listStyle(.plain)
                }
            }
            .navigationTitle("الإشارات المرجعية")
            .navigationDestination(for: ReaderTarget.self) { target in
                ReaderView(surahNumber: target.surah, initialAyah: target.ayah)
            }
        }
    }
}

private struct BookmarkRow: View {
    let bookmark: Bookmark
    private let library = QuranLibrary.shared

    var body: some View {
        let surah = library.surah(bookmark.surah)
        let ayah = library.ayah(bookmark.ref)
        VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 8) {
                AyahNumberBadge(number: bookmark.ayah, size: 26)
                Text(surah?.name ?? "")
                    .font(.custom(FontLoader.arabic, size: 18, relativeTo: .headline))
                Spacer()
                Text("\(ArabicText.digits(bookmark.surah)):\(ArabicText.digits(bookmark.ayah))")
                    .font(.caption2).foregroundStyle(.secondary)
            }
            if let ayah, let surah {
                Text(library.displayBody(ayah, in: surah))
                    .font(.custom(FontLoader.arabic, size: 20, relativeTo: .body))
                    .lineLimit(2)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
        }
        .padding(.vertical, 4)
    }
}
