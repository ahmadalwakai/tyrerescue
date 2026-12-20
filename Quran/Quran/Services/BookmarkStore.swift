import Foundation
import Observation

struct Bookmark: Identifiable, Codable, Hashable, Sendable {
    let surah: Int
    let ayah: Int
    var note: String
    let createdAt: Date

    var id: String { "\(surah):\(ayah)" }
    var ref: AyahRef { AyahRef(surah: surah, ayah: ayah) }
}

/// Bookmarks persisted as JSON in Application Support. Observed with iOS 17 Observation.
@Observable
@MainActor
final class BookmarkStore {
    private(set) var bookmarks: [Bookmark] = []

    @ObservationIgnored private let fileURL: URL

    init() {
        let fm = FileManager.default
        let dir = (try? fm.url(for: .applicationSupportDirectory, in: .userDomainMask,
                               appropriateFor: nil, create: true))
            ?? fm.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
        fileURL = dir.appendingPathComponent("bookmarks.json")
        load()
    }

    func isBookmarked(_ ref: AyahRef) -> Bool { bookmarks.contains { $0.ref == ref } }

    @discardableResult
    func toggle(_ ref: AyahRef, note: String = "") -> Bool {
        if let i = bookmarks.firstIndex(where: { $0.ref == ref }) {
            bookmarks.remove(at: i)
            save()
            return false
        }
        bookmarks.append(Bookmark(surah: ref.surah, ayah: ref.ayah, note: note, createdAt: Date()))
        sortInPlace()
        save()
        return true
    }

    func remove(_ ref: AyahRef) {
        bookmarks.removeAll { $0.ref == ref }
        save()
    }

    func remove(atOffsets offsets: IndexSet) {
        bookmarks.remove(atOffsets: offsets)
        save()
    }

    private func sortInPlace() {
        bookmarks.sort { ($0.surah, $0.ayah) < ($1.surah, $1.ayah) }
    }

    private func load() {
        guard let data = try? Data(contentsOf: fileURL),
              let decoded = try? JSONDecoder().decode([Bookmark].self, from: data) else { return }
        bookmarks = decoded
    }

    private func save() {
        guard let data = try? JSONEncoder().encode(bookmarks) else { return }
        try? data.write(to: fileURL, options: .atomic)
    }
}
