import Foundation

/// Each account that signs in on this device has its own folder of receipts, so
/// one person never sees another's.
struct LibraryRegistry {
    /// The folder used before there were accounts. The first account to sign in
    /// takes it, with whatever it already holds.
    static let original = "SlipVault"

    private static let assignedKey = "libraryByAccount"
    private static let unassignedKey = "unassignedLibraries"

    var defaults: UserDefaults = .standard

    func folder(for accountID: String) -> String {
        var assigned = assignments
        if let folder = assigned[accountID] { return folder }
        var unassigned = unassignedFolders
        let folder = unassigned.isEmpty ? "\(Self.original)-\(UUID().uuidString)" : unassigned.removeFirst()
        assigned[accountID] = folder
        defaults.set(assigned, forKey: Self.assignedKey)
        defaults.set(unassigned, forKey: Self.unassignedKey)
        return folder
    }

    /// After an account is deleted its receipts stay on the device and pass to
    /// the next new account that signs in. Nothing is erased.
    func release(_ accountID: String) {
        var assigned = assignments
        guard let folder = assigned.removeValue(forKey: accountID) else { return }
        defaults.set(assigned, forKey: Self.assignedKey)
        defaults.set([folder] + unassignedFolders, forKey: Self.unassignedKey)
    }

    private var assignments: [String: String] {
        defaults.dictionary(forKey: Self.assignedKey) as? [String: String] ?? [:]
    }

    private var unassignedFolders: [String] {
        defaults.stringArray(forKey: Self.unassignedKey) ?? [Self.original]
    }
}
