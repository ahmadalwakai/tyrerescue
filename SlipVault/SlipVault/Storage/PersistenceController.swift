import Foundation
import SwiftData

enum PersistenceController {
    static let schema = Schema([Receipt.self, ReceiptCategory.self, ReceiptPage.self, LineItem.self])

    /// A local store only: CloudKit is switched off explicitly.
    static func makeContainer(storeURL: URL) throws -> ModelContainer {
        let configuration = ModelConfiguration(schema: schema, url: storeURL, cloudKitDatabase: .none)
        return try ModelContainer(for: schema, configurations: [configuration])
    }
}
