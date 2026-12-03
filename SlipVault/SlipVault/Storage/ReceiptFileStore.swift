import Foundation

/// The receipt files on disk: one folder per receipt, named by its id.
///
/// New files are written to a staging folder and moved into place in one step.
/// Deleted folders go to a trash folder until the database has saved, so an
/// interrupted save or delete never leaves a receipt without its files.
struct ReceiptFileStore: Sendable {
    let locations: StorageLocations

    private var manager: FileManager { .default }

    func folder(for id: UUID) -> URL {
        locations.receiptsDirectory.appendingPathComponent(id.uuidString, isDirectory: true)
    }

    func url(for id: UUID, file: String) -> URL {
        folder(for: id).appendingPathComponent(file)
    }

    func exists(_ id: UUID, file: String) -> Bool {
        manager.fileExists(atPath: url(for: id, file: file).path)
    }

    func makeStagingFolder() throws -> URL {
        let folder = locations.stagingDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
        try manager.createDirectory(at: folder, withIntermediateDirectories: true)
        return folder
    }

    func write(_ data: Data, named name: String, in folder: URL) throws {
        try data.write(to: folder.appendingPathComponent(name), options: [.atomic, .completeFileProtection])
    }

    /// Moves a staging folder into place. Only call it for an id that has no
    /// saved receipt: a folder already there is left over from a failed save.
    func commit(_ staging: URL, as id: UUID) throws {
        let destination = folder(for: id)
        if manager.fileExists(atPath: destination.path) {
            try manager.removeItem(at: destination)
        }
        try manager.moveItem(at: staging, to: destination)
    }

    func discard(_ staging: URL) {
        try? manager.removeItem(at: staging)
    }

    func removeFolder(for id: UUID) {
        try? manager.removeItem(at: folder(for: id))
    }

    private func trashFolder(for id: UUID) -> URL {
        locations.trashDirectory.appendingPathComponent(id.uuidString, isDirectory: true)
    }

    func moveToTrash(_ id: UUID) throws {
        let source = folder(for: id)
        guard manager.fileExists(atPath: source.path) else { return }
        let destination = trashFolder(for: id)
        if manager.fileExists(atPath: destination.path) {
            try manager.removeItem(at: destination)
        }
        try manager.moveItem(at: source, to: destination)
    }

    func restoreFromTrash(_ id: UUID) throws {
        let source = trashFolder(for: id)
        guard manager.fileExists(atPath: source.path) else { return }
        try manager.moveItem(at: source, to: folder(for: id))
    }

    func emptyTrash(_ id: UUID) {
        try? manager.removeItem(at: trashFolder(for: id))
    }

    /// Finishes deletions cut short by the app being closed. A folder whose
    /// receipt still exists is put back; the rest are removed. Receipt folders
    /// outside the trash are never swept.
    func recover(existingIDs: Set<UUID>) {
        let trashed = (try? manager.contentsOfDirectory(atPath: locations.trashDirectory.path)) ?? []
        for name in trashed {
            guard let id = UUID(uuidString: name) else { continue }
            if existingIDs.contains(id) {
                try? restoreFromTrash(id)
            } else {
                emptyTrash(id)
            }
        }
        let staged = (try? manager.contentsOfDirectory(atPath: locations.stagingDirectory.path)) ?? []
        for name in staged {
            discard(locations.stagingDirectory.appendingPathComponent(name))
        }
    }

    func totalBytes() -> Int64 {
        guard let enumerator = manager.enumerator(
            at: locations.receiptsDirectory, includingPropertiesForKeys: [.fileSizeKey]
        ) else { return 0 }
        var total: Int64 = 0
        for case let file as URL in enumerator {
            total += Int64((try? file.resourceValues(forKeys: [.fileSizeKey]).fileSize) ?? 0)
        }
        return total
    }
}
