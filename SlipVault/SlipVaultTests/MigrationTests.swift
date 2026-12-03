import SwiftData
import XCTest
@testable import SlipVault

/// The models as version 1.0.0 (2) stored them. Their names must match.
enum V2Build {
    @Model
    final class Receipt {
        @Attribute(.unique) var id: UUID
        var title: String
        var merchant: String
        var date: Date
        var createdAt: Date
        var updatedAt: Date
        var notes: String
        var isFavorite: Bool
        var recognizedText: String
        var editedText: String?
        var recognitionStateRaw: String
        var contentHash: String
        var category: ReceiptCategory?
        @Relationship(deleteRule: .cascade, inverse: \ReceiptPage.receipt)
        var pages: [ReceiptPage] = []

        init(id: UUID, merchant: String) {
            self.id = id
            self.title = ""
            self.merchant = merchant
            self.date = .now
            self.createdAt = .now
            self.updatedAt = .now
            self.notes = "kept"
            self.isFavorite = true
            self.recognizedText = "TOTAL 5.00"
            self.editedText = nil
            self.recognitionStateRaw = "done"
            self.contentHash = "hash"
        }
    }

    @Model
    final class ReceiptCategory {
        @Attribute(.unique) var id: UUID
        var name: String
        var createdAt: Date
        @Relationship(deleteRule: .nullify, inverse: \Receipt.category)
        var receipts: [Receipt] = []

        init(name: String) {
            self.id = UUID()
            self.name = name
            self.createdAt = .now
        }
    }

    @Model
    final class ReceiptPage {
        var index: Int
        var kindRaw: String
        var originalFile: String
        var enhancedFile: String?
        var receipt: Receipt?

        init() {
            self.index = 0
            self.kindRaw = "image"
            self.originalFile = "page-1-original.jpg"
            self.enhancedFile = nil
        }
    }
}

@MainActor
final class MigrationTests: XCTestCase {
    func testALibraryFromTheEarlierVersionOpensWithItsReceipts() throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        let locations = StorageLocations(root: root)
        try locations.prepare()
        let id = UUID()

        do {
            let schema = Schema([V2Build.Receipt.self, V2Build.ReceiptCategory.self, V2Build.ReceiptPage.self])
            let configuration = ModelConfiguration(schema: schema, url: locations.storeURL, cloudKitDatabase: .none)
            let container = try ModelContainer(for: schema, configurations: [configuration])
            let context = container.mainContext
            let category = V2Build.ReceiptCategory(name: "Tools")
            let receipt = V2Build.Receipt(id: id, merchant: "Old Supplier")
            context.insert(category)
            context.insert(receipt)
            receipt.category = category
            receipt.pages = [V2Build.ReceiptPage()]
            try context.save()
        }

        let harness = try Harness(root: root)
        let receipt = try XCTUnwrap(harness.library.receipt(id: id))

        XCTAssertEqual(receipt.merchant, "Old Supplier")
        XCTAssertEqual(receipt.notes, "kept")
        XCTAssertTrue(receipt.isFavorite)
        XCTAssertEqual(receipt.recognizedText, "TOTAL 5.00")
        XCTAssertEqual(receipt.category?.name, "Tools")
        XCTAssertEqual(receipt.pages.count, 1)
        // Nothing is made up for it: it waits to be reviewed.
        XCTAssertTrue(receipt.needsReview)
        XCTAssertNil(receipt.totalAmount)
        XCTAssertTrue(receipt.lineItems.isEmpty)
    }
}
