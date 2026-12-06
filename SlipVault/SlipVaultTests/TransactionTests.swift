import SwiftData
import XCTest
@testable import SlipVault

@MainActor
final class TransactionTests: XCTestCase {
    private var calendar: Calendar {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = .current
        return calendar
    }

    private let text = """
    TRADE POINT
    Date: 31/07/2026 14:32
    SOCKET SET 38.99
    2 x WORK LIGHT 12.00 24.00
    TOTAL GBP 62.99
    """

    private func repository(_ harness: Harness) throws -> TransactionRepository {
        for name in ReceiptCategory.defaultNames {
            try harness.library.addCategory(named: name)
        }
        return TransactionRepository(library: harness.library)
    }

    private func scanned(_ harness: Harness, text: String) throws -> Receipt {
        let receipt = try harness.library.save(Fixtures.draft()).receipt
        receipt.recognizedText = text
        receipt.recognitionState = .done
        try harness.library.commit()
        return receipt
    }

    private func completeForm(_ harness: Harness, merchant: String, day: String) throws -> TransactionForm {
        var form = TransactionForm()
        form.merchant = merchant
        form.date = DayText.date(from: day)
        form.categoryID = try XCTUnwrap(harness.library.categories().first).id
        form.currency = "GBP"
        form.total = "10.00"
        return form
    }

    func testTheFormStartsFromTheTextAndNothingIsStoredUntilSave() throws {
        let harness = try Harness()
        let repository = try repository(harness)
        let receipt = try scanned(harness, text: text)

        let form = try repository.form(for: receipt)

        XCTAssertEqual(form.merchant, "TRADE POINT")
        XCTAssertEqual(form.currency, "GBP")
        XCTAssertEqual(form.total, "62.99")
        XCTAssertEqual(form.items.map(\.name), ["SOCKET SET", "WORK LIGHT"])
        XCTAssertEqual(form.itemCount, 3)
        XCTAssertEqual(try harness.library.category(id: form.categoryID)?.name, "Tools & Equipment")
        XCTAssertTrue(form.missing.isEmpty)

        XCTAssertTrue(receipt.needsReview)
        XCTAssertEqual(receipt.merchant, "")
        XCTAssertNil(receipt.totalAmount)
        XCTAssertTrue(receipt.lineItems.isEmpty)
    }

    func testSavedTransactionsSurviveReopeningWithTheirImagesAndText() throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        var id = UUID()
        do {
            let first = try Harness(root: root)
            let repository = try repository(first)
            let receipt = try scanned(first, text: text)
            var form = try repository.form(for: receipt)
            form.subtotal = "52.49"
            form.vat = "10.50"
            form.paymentMethod = "Cash"
            form.receiptNumber = "A-1"
            try repository.save(form, to: receipt)
            id = receipt.id
        }

        let second = try Harness(root: root)
        let receipt = try XCTUnwrap(second.library.receipt(id: id))
        let values = receipt.transaction

        XCTAssertFalse(receipt.needsReview)
        XCTAssertEqual(values.merchantName, "TRADE POINT")
        XCTAssertEqual(values.day, "2026-07-31")
        XCTAssertEqual(values.time, "14:32")
        XCTAssertEqual(values.currency, "GBP")
        XCTAssertEqual(values.totalAmount, Decimal(string: "62.99", locale: Money.posix))
        XCTAssertEqual(values.subtotal, Decimal(string: "52.49", locale: Money.posix))
        XCTAssertEqual(values.vatAmount, Decimal(string: "10.50", locale: Money.posix))
        XCTAssertEqual(values.paymentMethod, "Cash")
        XCTAssertEqual(values.receiptNumber, "A-1")
        XCTAssertEqual(values.lineItems.map(\.name), ["SOCKET SET", "WORK LIGHT"])
        XCTAssertEqual(values.lineItems.last?.unitPrice, 12)
        XCTAssertEqual(receipt.itemCount, 3)
        XCTAssertEqual(receipt.category?.name, "Tools & Equipment")
        XCTAssertEqual(receipt.recognizedText, text)
        let page = try XCTUnwrap(receipt.orderedPages.first)
        XCTAssertTrue(second.files.exists(id, file: page.originalFile))
    }

    func testSavingAgainReplacesTheItems() throws {
        let harness = try Harness()
        let repository = try repository(harness)
        let receipt = try scanned(harness, text: text)
        try repository.save(try repository.form(for: receipt), to: receipt)

        var form = try repository.form(for: receipt)
        form.items.removeLast()
        form.items.append(TransactionForm.Item())
        try repository.save(form, to: receipt)

        XCTAssertEqual(receipt.orderedLineItems.map(\.name), ["SOCKET SET"])
        XCTAssertEqual(try harness.container.mainContext.fetchCount(FetchDescriptor<LineItem>()), 1)
    }

    func testDeletingATransactionDeletesItsItems() throws {
        let harness = try Harness()
        let repository = try repository(harness)
        let receipt = try scanned(harness, text: text)
        try repository.save(try repository.form(for: receipt), to: receipt)

        try harness.library.delete(receipt)

        XCTAssertEqual(try harness.container.mainContext.fetchCount(FetchDescriptor<LineItem>()), 0)
    }

    func testRequiredValuesAreNotFilledInForTheUser() throws {
        let harness = try Harness()
        let repository = try repository(harness)
        let receipt = try scanned(harness, text: "Mystery Shop")

        let form = try repository.form(for: receipt)

        XCTAssertEqual(form.missing, [.date, .category, .total, .currency])
        XCTAssertThrowsError(try repository.save(form, to: receipt)) {
            XCTAssertEqual($0 as? TransactionError, .missing([.date, .category, .total, .currency]))
        }
        XCTAssertTrue(receipt.needsReview)
        XCTAssertEqual(receipt.merchant, "")
    }

    func testWhatCannotBeReadAsANumberIsRefused() throws {
        let harness = try Harness()
        let repository = try repository(harness)
        var form = try completeForm(harness, merchant: "A", day: "2026-07-31")

        form.total = "ten"
        XCTAssertThrowsError(try repository.createManual(id: UUID(), form: form)) {
            XCTAssertEqual($0 as? TransactionError, .notANumber("total amount"))
        }
        form.total = "10"
        form.items = [TransactionForm.Item(name: "Thing")]
        XCTAssertThrowsError(try repository.createManual(id: UUID(), form: form)) {
            XCTAssertEqual($0 as? TransactionError, .itemNeedsTotal("Thing"))
        }
        XCTAssertTrue(try harness.library.allReceipts().isEmpty)
    }

    func testManualTransactionsAreCreatedOnce() throws {
        let harness = try Harness()
        let repository = try repository(harness)
        var form = try completeForm(harness, merchant: "  Parking  ", day: "2026-07-31")
        form.title = " Meter "
        let id = UUID()

        try repository.createManual(id: id, form: form)
        try repository.createManual(id: id, form: form)

        XCTAssertEqual(try harness.library.allReceipts().count, 1)
        let receipt = try XCTUnwrap(harness.library.receipt(id: id))
        XCTAssertEqual(receipt.merchant, "Parking")
        XCTAssertEqual(receipt.title, "Meter")
        XCTAssertFalse(receipt.needsReview)
    }

    func testValuesSetByAnEarlierVersionAreKept() throws {
        let harness = try Harness()
        let repository = try repository(harness)
        let receipt = try scanned(harness, text: text)
        receipt.merchant = "My Supplier"
        receipt.category = try harness.library.categories().first { $0.name == "Office" }
        // The text says 31 July; the user had set 8 July by hand.
        receipt.date = try XCTUnwrap(DayText.date(from: "2026-07-08", calendar: calendar))

        let form = try repository.form(for: receipt, calendar: calendar)

        XCTAssertEqual(form.merchant, "My Supplier")
        XCTAssertEqual(try harness.library.category(id: form.categoryID)?.name, "Office")
        XCTAssertEqual(DayText.string(from: try XCTUnwrap(form.date), calendar: calendar), "2026-07-08")
    }

    func testTheTextGivesTheDateWhenTheUserHadNotSetOne() throws {
        let harness = try Harness()
        let repository = try repository(harness)
        let receipt = try scanned(harness, text: text)

        let form = try repository.form(for: receipt, calendar: calendar)

        XCTAssertEqual(DayText.string(from: try XCTUnwrap(form.date), calendar: calendar), "2026-07-31")

        // Receipts added by hand in earlier versions read the clock twice, so
        // their date can be seconds from when they were added, on the same day.
        let added = try XCTUnwrap(DayText.date(from: "2026-12-01", calendar: calendar))
        receipt.createdAt = added
        receipt.date = added.addingTimeInterval(-5)

        let again = try repository.form(for: receipt, calendar: calendar)

        XCTAssertEqual(DayText.string(from: try XCTUnwrap(again.date), calendar: calendar), "2026-07-31")
    }

    func testExtractingAgainKeepsSavedValuesTheTextDoesNotGive() throws {
        let harness = try Harness()
        let repository = try repository(harness)
        let receipt = try scanned(harness, text: text)
        var form = try repository.form(for: receipt)
        form.paymentMethod = "Cash"
        form.total = "60.00"
        try repository.save(form, to: receipt)

        let again = try repository.form(for: receipt, extractAgain: true)

        XCTAssertEqual(again.total, "62.99")
        XCTAssertEqual(again.paymentMethod, "Cash")
        // The saved value changes only on Save.
        XCTAssertEqual(receipt.totalAmount, 60)
        XCTAssertEqual(try repository.form(for: receipt).total, "60.00")
    }

    func testGroupingByDate() throws {
        let harness = try Harness()
        let repository = try repository(harness)
        for (merchant, day) in [("Older", "2026-07-28"), ("Newer", "2026-07-31"), ("Also Newer", "2026-07-31")] {
            try repository.createManual(id: UUID(), form: try completeForm(harness, merchant: merchant, day: day))
        }
        _ = try scanned(harness, text: text)

        let sections = TransactionSection.group(try harness.library.allReceipts())

        XCTAssertEqual(sections.map(\.id), [TransactionSection.needsReviewID, "2026-07-31", "2026-07-28"])
        XCTAssertEqual(sections.map(\.title), ["Needs Review", "31 Jul 2026", "28 Jul 2026"])
        XCTAssertEqual(sections[1].receipts.map(\.merchant), ["Also Newer", "Newer"])
        XCTAssertEqual(
            TransactionSection.group(try harness.library.allReceipts(), sort: .oldest).map(\.id),
            [TransactionSection.needsReviewID, "2026-07-28", "2026-07-31"]
        )
    }

    func testTheWordsOfACard() throws {
        let harness = try Harness()
        let repository = try repository(harness)
        var form = try completeForm(harness, merchant: "TRADE POINT", day: "2026-07-31")
        form.categoryID = try harness.library.categories().first { $0.name == "Tools & Equipment" }?.id
        form.total = "126.21"
        form.items = [TransactionForm.Item(name: "Lights", quantity: "5", totalPrice: "126.21")]
        let receipt = try repository.createManual(id: UUID(), form: form)

        let summary = TransactionSummary(receipt)

        XCTAssertEqual(summary.title, "TRADE POINT")
        XCTAssertEqual(summary.detail, "31 Jul 2026 · 5 items · Tools & Equipment")
        XCTAssertEqual(summary.amount, "126.21 GBP")
        XCTAssertNil(summary.status)
    }

    private func card(
        _ receipt: Receipt, repository: TransactionRepository
    ) throws -> TransactionSummary {
        let reading = try repository.cardReading(
            for: receipt, parsed: ReceiptParser.parse(receipt.text, calendar: calendar), calendar: calendar
        )
        return TransactionSummary(receipt, reading: reading, calendar: calendar)
    }

    /// A scanned receipt reads like a transaction straight away, marked as
    /// still to be checked, and nothing is stored for it.
    func testTheCardOfAReceiptToReviewShowsWhatTheTextSays() throws {
        let harness = try Harness()
        let repository = try repository(harness)
        let receipt = try scanned(harness, text: text)

        let summary = try card(receipt, repository: repository)

        XCTAssertEqual(summary.title, "TRADE POINT")
        XCTAssertEqual(summary.detail, "31 Jul 2026 · 3 items · Tools & Equipment")
        XCTAssertEqual(summary.amount, "62.99 GBP")
        XCTAssertEqual(summary.status, TransactionSummary.needsReview)
        XCTAssertTrue(receipt.needsReview)
        XCTAssertEqual(receipt.merchant, "")
        XCTAssertNil(receipt.category)
        XCTAssertNil(receipt.totalAmount)
    }

    func testTheCardOfAReceiptToReviewKeepsWhatTheUserSet() throws {
        let harness = try Harness()
        let repository = try repository(harness)
        let receipt = try scanned(harness, text: text)
        receipt.merchant = "My Supplier"
        receipt.category = try harness.library.categories().first { $0.name == "Office" }

        let summary = try card(receipt, repository: repository)

        XCTAssertEqual(summary.title, "My Supplier")
        XCTAssertEqual(summary.detail, "31 Jul 2026 · 3 items · Office")

        // A title the user typed stays while no merchant is set.
        receipt.merchant = ""
        receipt.title = "Van tools"
        XCTAssertEqual(try card(receipt, repository: repository).title, "Van tools")
    }

    /// The rules' category shows only when the library has it, as in the form.
    func testTheCardOfAReceiptToReviewShowsOnlyCategoriesInTheLibrary() throws {
        let harness = try Harness()
        let repository = TransactionRepository(library: harness.library)
        let receipt = try scanned(harness, text: text)

        let summary = try card(receipt, repository: repository)

        XCTAssertEqual(summary.detail, "31 Jul 2026 · 3 items")
        XCTAssertNil(try repository.form(for: receipt).categoryID)
    }

    /// Text that is not a receipt gives no amount and no count of items, and
    /// the card says when it was added while the text is being read.
    func testTheCardOfAReceiptToReviewInventsNothing() throws {
        let harness = try Harness()
        let repository = try repository(harness)
        let receipt = try scanned(harness, text: text)
        let added = "Added \(receipt.createdAt.receiptDay)"

        let reading = TransactionSummary(receipt, reading: nil, calendar: calendar)
        XCTAssertEqual(reading.title, "Untitled Receipt")
        XCTAssertEqual(reading.detail, added)
        XCTAssertNil(reading.amount)
        XCTAssertEqual(reading.status, TransactionSummary.needsReview)

        receipt.recognizedText = ""
        let empty = try card(receipt, repository: repository)
        XCTAssertEqual(empty.title, "Untitled Receipt")
        XCTAssertEqual(empty.detail, added)
        XCTAssertNil(empty.amount)

        receipt.recognizedText = "Thank you for visiting"
        let words = try card(receipt, repository: repository)
        XCTAssertNil(words.amount)
        XCTAssertTrue(words.detail.hasPrefix(added))
        XCTAssertFalse(words.detail.contains("item"))
    }

    func testSearchFindsItemsAndReceiptNumbers() throws {
        let harness = try Harness()
        let repository = try repository(harness)
        var form = try completeForm(harness, merchant: "A Shop", day: "2026-07-31")
        form.items = [TransactionForm.Item(name: "Ratchet", totalPrice: "10.00")]
        form.receiptNumber = "ZX-77"
        let receipt = try repository.createManual(id: UUID(), form: form)

        XCTAssertEqual(ReceiptQuery(searchText: "ratchet").apply(to: [receipt]).count, 1)
        XCTAssertEqual(ReceiptQuery(searchText: "zx-77").apply(to: [receipt]).count, 1)
        XCTAssertEqual(ReceiptQuery(searchText: "hammer").apply(to: [receipt]).count, 0)
    }

    func testTheOldToolsCategoryIsRenamedOnce() throws {
        let harness = try Harness()
        let defaults = try XCTUnwrap(UserDefaults(suiteName: UUID().uuidString))
        let tools = try harness.library.addCategory(named: "Tools")

        try harness.library.seedDefaultCategories(defaults: defaults)

        XCTAssertEqual(tools.name, "Tools & Equipment")
        XCTAssertEqual(try harness.library.categories().count, 1)
        // A category the user names "Tools" afterwards is left alone.
        let own = try harness.library.addCategory(named: "Tools")
        try harness.library.seedDefaultCategories(defaults: defaults)
        XCTAssertEqual(own.name, "Tools")
    }
}
