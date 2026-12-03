import Foundation

/// Everything the app keeps, inside its own Application Support folder.
struct StorageLocations: Sendable {
    let root: URL

    var storeDirectory: URL { root.appendingPathComponent("Store", isDirectory: true) }
    var storeURL: URL { storeDirectory.appendingPathComponent("SlipVault.store") }
    var receiptsDirectory: URL { root.appendingPathComponent("Receipts", isDirectory: true) }
    var stagingDirectory: URL { root.appendingPathComponent("Staging", isDirectory: true) }
    var trashDirectory: URL { root.appendingPathComponent("Trash", isDirectory: true) }

    /// The folder of one account's receipts, named by `LibraryRegistry`.
    static func standard(folder: String) throws -> StorageLocations {
        let support = try FileManager.default.url(
            for: .applicationSupportDirectory, in: .userDomainMask, appropriateFor: nil, create: true
        )
        return StorageLocations(root: support.appendingPathComponent(folder, isDirectory: true))
    }

    /// Creates the folders with iOS data protection: files are encrypted and
    /// unreadable while the device is locked. The database stays readable while
    /// it is open, so locking the screen cannot interrupt a write.
    func prepare() throws {
        try create(storeDirectory, protection: .completeUnlessOpen)
        for directory in [receiptsDirectory, stagingDirectory, trashDirectory] {
            try create(directory, protection: .complete)
        }
    }

    private func create(_ directory: URL, protection: FileProtectionType) throws {
        let manager = FileManager.default
        try manager.createDirectory(at: directory, withIntermediateDirectories: true)
        try manager.setAttributes([.protectionKey: protection], ofItemAtPath: directory.path)
    }
}
