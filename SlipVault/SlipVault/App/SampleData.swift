#if DEBUG
import Foundation

/// Made-up transactions for the build script's screenshots, in debug builds
/// only: `-sampleData list`, `detail` or `review`.
@MainActor
enum SampleData {
    static let receiptText = """
    TRADE POINT
    Unit 4 Hillington Park
    Date: 31/07/2026 14:32
    Receipt No: TP-10482
    TORQUE WRENCH 42.50
    SOCKET SET 38.99
    2 x WORK LIGHT 12.00 24.00
    CABLE TIES 4.99
    SUBTOTAL 110.48
    VAT 20% 22.10
    TOTAL GBP 132.58
    VISA DEBIT 132.58
    """

    static func insertIfRequested(library: ReceiptLibrary, router: AppRouter) {
        guard let mode = UserDefaults.standard.string(forKey: "sampleData") else { return }
        do {
            // Only ever into an empty library: nothing is replaced.
            if try library.allReceipts().isEmpty {
                try insert(library: library)
            }
            let receipts = try library.allReceipts()
            // Moves only once the first screen is up, as a tap would. A switch
            // made during launch left iPad showing the Home screen.
            Task { @MainActor in
                try? await Task.sleep(for: .seconds(2))
                show(mode, receipts: receipts, router: router)
            }
        } catch {
            assertionFailure("Sample data: \(error)")
        }
    }

    private static func show(_ mode: String, receipts: [Receipt], router: AppRouter) {
        switch mode {
        case "detail":
            if let saved = receipts.first(where: { $0.merchant == "TRADE POINT" }) {
                router.open(saved.id)
            }
        case "review":
            if let waiting = receipts.first(where: \.needsReview) {
                router.open(waiting.id)
                router.pendingReviewID = waiting.id
            }
        default:
            router.tab = .transactions
        }
    }

    private static func insert(library: ReceiptLibrary) throws {
        let repository = TransactionRepository(library: library)
        // One reading of the clock, as a real import makes: a date on another
        // day than the one it was added counts as chosen by the user.
        let now = Date.now
        let waiting = Receipt(date: now, createdAt: now, recognitionState: .done)
        library.context.insert(waiting)
        waiting.recognizedText = receiptText
        try library.commit()

        try save("TRADE POINT", day: "2026-07-31", category: "Tools & Equipment",
                 items: [("Torque wrench", 1, "42.50"), ("Socket set", 1, "38.99"),
                         ("Work light", 2, "39.73"), ("Cable ties", 1, "4.99")],
                 total: "126.21", repository: repository, library: library)
        try save("CORNER GARAGE", day: "2026-07-31", category: "Fuel",
                 items: [("Diesel", 1, "54.10")], total: "54.10", repository: repository, library: library)
        try save("CITY PARKING", day: "2026-07-28", category: "Travel",
                 items: [], total: "6.00", repository: repository, library: library)
    }

    private static func save(
        _ merchant: String, day: String, category: String, items: [(String, Int, String)], total: String,
        repository: TransactionRepository, library: ReceiptLibrary
    ) throws {
        var form = TransactionForm()
        form.merchant = merchant
        form.date = DayText.date(from: day)
        form.categoryID = try library.categories().first { $0.name == category }?.id
        form.currency = "GBP"
        form.total = total
        form.items = items.map { TransactionForm.Item(name: $0.0, quantity: "\($0.1)", totalPrice: $0.2) }
        try repository.createManual(id: UUID(), form: form)
    }
}
#endif
