import XCTest
@testable import SlipVault

@MainActor
final class LibraryTests: XCTestCase {
    func testSavingStoresTheFiles() throws {
        let harness = try Harness()
        let receipt = try harness.library.save(Fixtures.draft()).receipt

        let page = try XCTUnwrap(receipt.orderedPages.first)
        XCTAssertTrue(harness.files.exists(receipt.id, file: page.originalFile))
        XCTAssertTrue(harness.files.exists(receipt.id, file: try XCTUnwrap(page.enhancedFile)))
        XCTAssertTrue(harness.contents(of: harness.locations.stagingDirectory).isEmpty)
    }

    func testReceiptsAndFilesSurviveReopeningTheStore() throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        var id = UUID()
        do {
            let first = try Harness(root: root)
            let receipt = try first.library.save(Fixtures.draft()).receipt
            var fields = ReceiptFields(receipt)
            fields.merchant = "Corner Garage"
            try first.library.update(receipt, with: fields)
            id = receipt.id
        }
        let second = try Harness(root: root)
        let receipt = try XCTUnwrap(second.library.receipt(id: id))
        XCTAssertEqual(receipt.merchant, "Corner Garage")
        XCTAssertEqual(receipt.pages.count, 1)
        XCTAssertTrue(second.files.exists(id, file: try XCTUnwrap(receipt.orderedPages.first).originalFile))
    }

    func testSavingTheSameDraftTwiceMakesOneReceipt() throws {
        let harness = try Harness()
        let draft = Fixtures.draft()
        _ = try harness.library.save(draft)
        guard case .alreadySaved = try harness.library.save(draft) else {
            return XCTFail("Expected the first receipt back")
        }
        XCTAssertEqual(try harness.library.allReceipts().count, 1)
    }

    func testImportingTheSameContentTwiceMakesOneReceipt() throws {
        let harness = try Harness()
        _ = try harness.library.save(Fixtures.draft(hash: "same"))
        _ = try harness.library.save(Fixtures.draft(hash: "same"))
        XCTAssertEqual(try harness.library.allReceipts().count, 1)
        XCTAssertEqual(harness.contents(of: harness.locations.receiptsDirectory).count, 1)
    }

    func testManualReceiptsAreCreatedOnceAndDoNotMatchEachOther() throws {
        let harness = try Harness()
        let id = UUID()
        var fields = ReceiptFields()
        fields.title = "  Parking  "
        try harness.library.createManual(id: id, fields: fields)
        try harness.library.createManual(id: id, fields: fields)
        try harness.library.createManual(id: UUID(), fields: fields)

        XCTAssertEqual(try harness.library.allReceipts().count, 2)
        XCTAssertEqual(try harness.library.receipt(id: id)?.title, "Parking")
    }

    func testNothingIsInventedForANewReceipt() throws {
        let harness = try Harness()
        let receipt = try harness.library.save(Fixtures.draft()).receipt
        XCTAssertEqual(receipt.title, "")
        XCTAssertEqual(receipt.merchant, "")
        XCTAssertNil(receipt.category)
        XCTAssertEqual(receipt.displayTitle, "Untitled Receipt")
    }

    func testDeletingRemovesTheReceiptAndItsFiles() throws {
        let harness = try Harness()
        let receipt = try harness.library.save(Fixtures.draft()).receipt
        try harness.library.delete(receipt)

        XCTAssertTrue(try harness.library.allReceipts().isEmpty)
        XCTAssertTrue(harness.contents(of: harness.locations.receiptsDirectory).isEmpty)
        XCTAssertTrue(harness.contents(of: harness.locations.trashDirectory).isEmpty)
    }

    func testRecoveryRestoresFilesOfAReceiptThatWasNotDeleted() throws {
        let harness = try Harness()
        let receipt = try harness.library.save(Fixtures.draft()).receipt
        // The app closed after the files moved and before the database saved.
        try harness.files.moveToTrash(receipt.id)

        harness.library.recoverInterruptedChanges()

        let page = try XCTUnwrap(receipt.orderedPages.first)
        XCTAssertTrue(harness.files.exists(receipt.id, file: page.originalFile))
    }

    func testRecoveryClearsLeftoversOfFinishedDeletions() throws {
        let harness = try Harness()
        let staging = try harness.files.makeStagingFolder()
        try harness.files.write(Data("x".utf8), named: "x", in: staging)
        let gone = UUID()
        try harness.files.commit(try harness.files.makeStagingFolder(), as: gone)
        try harness.files.moveToTrash(gone)

        harness.library.recoverInterruptedChanges()

        XCTAssertTrue(harness.contents(of: harness.locations.stagingDirectory).isEmpty)
        XCTAssertTrue(harness.contents(of: harness.locations.trashDirectory).isEmpty)
    }

    func testCategoryNamesAreRequiredAndUnique() throws {
        let harness = try Harness()
        try harness.library.addCategory(named: "Fuel")
        XCTAssertThrowsError(try harness.library.addCategory(named: " fuel ")) {
            XCTAssertEqual($0 as? LibraryError, .duplicateCategoryName)
        }
        XCTAssertThrowsError(try harness.library.addCategory(named: "   ")) {
            XCTAssertEqual($0 as? LibraryError, .emptyCategoryName)
        }
    }

    func testDeletingACategoryKeepsItsReceipts() throws {
        let harness = try Harness()
        let category = try harness.library.addCategory(named: "Fuel")
        var fields = ReceiptFields()
        fields.categoryID = category.id
        let id = UUID()
        try harness.library.createManual(id: id, fields: fields)

        try harness.library.delete(category)

        XCTAssertNil(try XCTUnwrap(harness.library.receipt(id: id)).category)
    }

    func testDefaultCategoriesAreAddedOnce() throws {
        let harness = try Harness()
        let defaults = try XCTUnwrap(UserDefaults(suiteName: UUID().uuidString))
        try harness.library.seedDefaultCategories(defaults: defaults)
        try harness.library.seedDefaultCategories(defaults: defaults)
        XCTAssertEqual(try harness.library.categories().count, ReceiptCategory.defaultNames.count)

        for category in try harness.library.categories() {
            try harness.library.delete(category)
        }
        try harness.library.seedDefaultCategories(defaults: defaults)
        XCTAssertTrue(try harness.library.categories().isEmpty)
    }
}
