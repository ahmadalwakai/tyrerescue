import Foundation

/// What the user reviews and edits before a transaction is saved. Empty text and
/// nil mean not known.
struct TransactionForm: Equatable {
    struct Item: Identifiable, Equatable {
        var id = UUID()
        var name = ""
        var quantity = "1"
        var unitPrice = ""
        var totalPrice = ""

        /// A row that was added and never filled in.
        var isBlank: Bool {
            [name, unitPrice, totalPrice].allSatisfy { $0.trimmed.isEmpty }
        }
    }

    /// The values a transaction cannot be saved without.
    enum RequiredField: String, CaseIterable {
        case merchant = "merchant name"
        case date
        case category
        case total = "total amount"
        case currency
    }

    var title = ""
    var merchant = ""
    var date: Date?
    var time: Date?
    var categoryID: UUID?
    var currency = ""
    var subtotal = ""
    var vat = ""
    var total = ""
    var paymentMethod = ""
    var receiptNumber = ""
    var notes = ""
    var items: [Item] = []

    init() {}

    init(_ values: TransactionValues, categoryID: UUID?, title: String, notes: String, calendar: Calendar = .current) {
        self.title = title
        self.notes = notes
        self.categoryID = categoryID
        merchant = values.merchantName ?? ""
        date = values.day.flatMap { DayText.date(from: $0, calendar: calendar) }
        time = values.time.flatMap { Self.time(from: $0, calendar: calendar) }
        currency = values.currency ?? ""
        subtotal = Money.fieldText(values.subtotal, currency: values.currency)
        vat = Money.fieldText(values.vatAmount, currency: values.currency)
        total = Money.fieldText(values.totalAmount, currency: values.currency)
        paymentMethod = values.paymentMethod ?? ""
        receiptNumber = values.receiptNumber ?? ""
        items = values.lineItems.map { line in
            Item(
                name: line.name,
                quantity: Money.stored(line.quantity) ?? "1",
                unitPrice: Money.fieldText(line.unitPrice, currency: values.currency),
                totalPrice: Money.fieldText(line.totalPrice, currency: values.currency)
            )
        }
    }

    var missing: [RequiredField] {
        RequiredField.allCases.filter { field in
            switch field {
            case .merchant: merchant.trimmed.isEmpty
            case .date: date == nil
            case .category: categoryID == nil
            case .total: total.trimmed.isEmpty
            case .currency: currency.isEmpty
            }
        }
    }

    /// The number of items the filled-in rows add up to.
    var itemCount: Int {
        ItemCount.of(items.filter { !$0.isBlank }.map { AmountScanner.decimal($0.quantity.trimmed) ?? 1 })
    }

    /// The typed values. Anything that cannot be read is an error, never a guess.
    func values(calendar: Calendar = .current) throws -> TransactionValues {
        func amount(_ text: String, _ label: String) throws -> Decimal? {
            guard !text.trimmed.isEmpty else { return nil }
            guard let value = AmountScanner.typed(text) else { throw TransactionError.notANumber(label) }
            return value
        }

        let lines = try items.filter { !$0.isBlank }.map { item -> LineItemValues in
            let name = item.name.trimmed
            guard !name.isEmpty else { throw TransactionError.itemNeedsName }
            guard let quantity = AmountScanner.decimal(item.quantity.trimmed), quantity > 0 else {
                throw TransactionError.itemNeedsQuantity(name)
            }
            guard let total = try amount(item.totalPrice, "total of \(name)") else {
                throw TransactionError.itemNeedsTotal(name)
            }
            return LineItemValues(
                name: name,
                quantity: quantity,
                unitPrice: try amount(item.unitPrice, "unit price of \(name)"),
                totalPrice: total
            )
        }

        return TransactionValues(
            merchantName: merchant.trimmed.nilIfEmpty,
            day: date.map { DayText.string(from: $0, calendar: calendar) },
            time: time.map { Self.timeText($0, calendar: calendar) },
            subtotal: try amount(subtotal, "subtotal"),
            vatAmount: try amount(vat, "VAT"),
            totalAmount: try amount(total, "total amount"),
            currency: currency.nilIfEmpty,
            paymentMethod: paymentMethod.trimmed.nilIfEmpty,
            receiptNumber: receiptNumber.trimmed.nilIfEmpty,
            lineItems: lines
        )
    }

    static func time(from text: String, calendar: Calendar) -> Date? {
        let parts = text.split(separator: ":").compactMap { Int($0) }
        guard parts.count == 2 else { return nil }
        return calendar.date(bySettingHour: parts[0], minute: parts[1], second: 0, of: .now)
    }

    static func timeText(_ date: Date, calendar: Calendar) -> String {
        let parts = calendar.dateComponents([.hour, .minute], from: date)
        return String(format: "%02d:%02d", parts.hour ?? 0, parts.minute ?? 0)
    }
}

enum TransactionError: LocalizedError, Equatable {
    case missing([TransactionForm.RequiredField])
    case notANumber(String)
    case itemNeedsName
    case itemNeedsQuantity(String)
    case itemNeedsTotal(String)

    var errorDescription: String? {
        switch self {
        case .missing(let fields): "Still needed: \(fields.map(\.rawValue).joined(separator: ", "))."
        case .notANumber(let label): "The \(label) isn't a number."
        case .itemNeedsName: "Every item needs a name."
        case .itemNeedsQuantity(let name): "Enter a quantity above zero for \(name)."
        case .itemNeedsTotal(let name): "Enter the total price of \(name)."
        }
    }
}

private extension String {
    var trimmed: String { trimmingCharacters(in: .whitespacesAndNewlines) }
    var nilIfEmpty: String? { isEmpty ? nil : self }
}
