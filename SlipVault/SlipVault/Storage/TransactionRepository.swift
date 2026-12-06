import Foundation
import SwiftData

/// What a receipt's text says, with anything the user had already set winning.
/// The review form starts from it, and the card of a receipt still to be
/// checked shows it. Nothing is stored.
enum ReceiptReading {
    /// `parsed` is the text already read, for a card that reads it off the main
    /// thread; nil reads it here. `extractAgain` reads the text again over a
    /// saved transaction, keeping saved values the text does not give.
    static func read(
        _ receipt: Receipt, parsed: ParsedReceipt? = nil, extractAgain: Bool = false,
        now: Date = .now, calendar: Calendar = .current
    ) -> ParsedReceipt {
        let saved = receipt.transaction
        let parsed = parsed ?? ReceiptParser.parse(receipt.text, now: now, calendar: calendar)
        var values = parsed.values
        if extractAgain {
            values.merchantName = values.merchantName ?? saved.merchantName
            values.day = values.day ?? saved.day
            values.time = values.time ?? saved.time
            values.subtotal = values.subtotal ?? saved.subtotal
            values.vatAmount = values.vatAmount ?? saved.vatAmount
            values.totalAmount = values.totalAmount ?? saved.totalAmount
            values.currency = values.currency ?? saved.currency
            values.paymentMethod = values.paymentMethod ?? saved.paymentMethod
            values.receiptNumber = values.receiptNumber ?? saved.receiptNumber
            if values.lineItems.isEmpty { values.lineItems = saved.lineItems }
        } else {
            values.merchantName = saved.merchantName ?? values.merchantName
        }
        // A date on another day than the one it was added was chosen by the
        // user, in a version before transactions. Like the merchant, it wins over
        // the text, unless the text is being read again. Days are compared, not
        // instants: receipts added by hand back then got two clock readings.
        let chosenDay = DayText.string(from: receipt.date, calendar: calendar)
        if chosenDay != DayText.string(from: receipt.createdAt, calendar: calendar),
           !extractAgain || values.day == nil {
            values.day = chosenDay
        }
        // A category the user chose wins over the rules.
        return ParsedReceipt(values: values, categoryName: receipt.category?.name ?? parsed.categoryName)
    }
}

/// Reading and saving transactions. A transaction lives on its receipt, so it
/// stays linked to the original images and the recognised text.
@MainActor
struct TransactionRepository {
    let library: ReceiptLibrary

    /// The form to review. A saved transaction is shown as saved. Otherwise it
    /// starts from what the receipt's text says, and anything the user had
    /// already set wins. Nothing is stored until the user saves.
    ///
    /// `extractAgain` reads the text again over a saved transaction, keeping
    /// saved values the text does not give.
    func form(
        for receipt: Receipt, extractAgain: Bool = false, now: Date = .now, calendar: Calendar = .current
    ) throws -> TransactionForm {
        if !receipt.needsReview, !extractAgain {
            return TransactionForm(
                receipt.transaction, categoryID: receipt.category?.id, title: receipt.title, notes: receipt.notes,
                calendar: calendar
            )
        }

        let read = ReceiptReading.read(receipt, extractAgain: extractAgain, now: now, calendar: calendar)
        let categoryID = try receipt.category?.id ?? category(named: read.categoryName)?.id
        return TransactionForm(
            read.values, categoryID: categoryID, title: receipt.title, notes: receipt.notes, calendar: calendar
        )
    }

    /// What the card of a receipt still to be checked shows: its text, read
    /// off the main thread, as the review form will start. The rules' category
    /// counts only when the library has it, as in the form.
    func cardReading(for receipt: Receipt, parsed: ParsedReceipt, calendar: Calendar = .current) throws -> ParsedReceipt {
        var read = ReceiptReading.read(receipt, parsed: parsed, calendar: calendar)
        if receipt.category == nil {
            read.categoryName = try category(named: read.categoryName)?.name
        }
        return read
    }

    private func category(named name: String?) throws -> ReceiptCategory? {
        guard let name else { return nil }
        return try library.categories().first { $0.name.compare(name, options: .caseInsensitive) == .orderedSame }
    }

    /// Saves a reviewed transaction.
    func save(_ form: TransactionForm, to receipt: Receipt, now: Date = .now, calendar: Calendar = .current) throws {
        let checked = try check(form, calendar: calendar)
        apply(checked, form: form, to: receipt, now: now, calendar: calendar)
        try library.commit()
    }

    /// A transaction typed in by hand, with no files. The id comes from the
    /// form, so saving the form twice makes one transaction.
    @discardableResult
    func createManual(
        id: UUID, form: TransactionForm, now: Date = .now, calendar: Calendar = .current
    ) throws -> Receipt {
        if let existing = try library.receipt(id: id) { return existing }
        let checked = try check(form, calendar: calendar)
        let receipt = Receipt(id: id, date: now, createdAt: now, recognitionState: .done)
        library.context.insert(receipt)
        apply(checked, form: form, to: receipt, now: now, calendar: calendar)
        try library.commit()
        return receipt
    }

    private typealias Checked = (values: TransactionValues, category: ReceiptCategory)

    /// Everything is checked before anything is changed.
    private func check(_ form: TransactionForm, calendar: Calendar) throws -> Checked {
        guard form.missing.isEmpty else { throw TransactionError.missing(form.missing) }
        let values = try form.values(calendar: calendar)
        // The category may have been deleted while the form was open.
        guard let category = try library.category(id: form.categoryID) else {
            throw TransactionError.missing([.category])
        }
        return (values, category)
    }

    private func apply(
        _ checked: Checked, form: TransactionForm, to receipt: Receipt, now: Date, calendar: Calendar
    ) {
        let values = checked.values
        receipt.title = form.title.trimmingCharacters(in: .whitespacesAndNewlines)
        receipt.notes = form.notes
        receipt.merchant = values.merchantName ?? ""
        receipt.category = checked.category
        receipt.transactionDay = values.day
        receipt.transactionTime = values.time
        if let day = values.day.flatMap({ DayText.date(from: $0, calendar: calendar) }) {
            receipt.date = day
        }
        receipt.subtotalText = Money.stored(values.subtotal)
        receipt.vatText = Money.stored(values.vatAmount)
        receipt.totalText = Money.stored(values.totalAmount)
        receipt.currencyCode = values.currency
        receipt.paymentMethod = values.paymentMethod
        receipt.receiptNumber = values.receiptNumber

        let old = receipt.lineItems
        receipt.lineItems = values.lineItems.enumerated().map { LineItem(index: $0.offset, values: $0.element) }
        for item in old {
            library.context.delete(item)
        }
        receipt.reviewedAt = now
        receipt.updatedAt = now
    }
}

/// A group of the transaction list.
struct TransactionSection: Identifiable {
    static let needsReviewID = "review"

    /// `needsReviewID`, or the day as `yyyy-MM-dd`.
    let id: String
    let title: String
    let receipts: [Receipt]

    /// Receipts still to be checked come first, then saved transactions grouped
    /// by their date.
    static func group(
        _ receipts: [Receipt], sort: ReceiptSort = .newest, calendar: Calendar = .current
    ) -> [TransactionSection] {
        var sections: [TransactionSection] = []
        let waiting = receipts.filter(\.needsReview).sorted { $0.createdAt > $1.createdAt }
        if !waiting.isEmpty {
            sections.append(TransactionSection(id: needsReviewID, title: "Needs Review", receipts: waiting))
        }

        let byDay = Dictionary(grouping: receipts.filter { !$0.needsReview }) {
            $0.transactionDay ?? DayText.string(from: $0.date, calendar: calendar)
        }
        let newestFirst = sort == .newest
        for day in byDay.keys.sorted(by: { newestFirst ? $0 > $1 : $0 < $1 }) {
            let items = (byDay[day] ?? []).sorted { first, second in
                let a = (first.transactionTime ?? "", first.createdAt)
                let b = (second.transactionTime ?? "", second.createdAt)
                return newestFirst ? a > b : a < b
            }
            let title = DayText.date(from: day, calendar: calendar)?.receiptDay ?? day
            sections.append(TransactionSection(id: day, title: title, receipts: items))
        }
        return sections
    }
}

/// The words of a transaction card.
struct TransactionSummary: Equatable {
    static let needsReview = "Needs review"

    let title: String
    let detail: String
    /// Nil when a receipt still to be checked gives no total.
    let amount: String?
    /// `needsReview` until the user has checked and saved the transaction.
    let status: String?

    /// `reading` is what a receipt still to be checked reads as (see
    /// `TransactionRepository.cardReading`), nil while it is being read. It is
    /// shown so a receipt reads like a transaction as soon as it is scanned,
    /// marked to check. Only what was read is shown: nothing is made up.
    init(_ receipt: Receipt, reading: ParsedReceipt? = nil, calendar: Calendar = .current) {
        guard !receipt.needsReview else {
            let values = reading?.values ?? TransactionValues()
            let day = values.day.flatMap { DayText.date(from: $0, calendar: calendar) }
            // A title the user typed stays, unless they also set a merchant.
            title = receipt.merchantName ?? (receipt.title.isEmpty ? values.merchantName : nil) ?? receipt.displayTitle
            detail = [
                day?.receiptDay ?? "Added \(receipt.createdAt.receiptDay)",
                values.lineItems.isEmpty ? nil : ItemCount.label(values.itemCount),
                reading?.categoryName ?? receipt.category?.name
            ]
            .compactMap { $0 }
            .joined(separator: " · ")
            amount = values.totalAmount.map { Money.text($0, currency: values.currency) }
            status = Self.needsReview
            return
        }
        title = receipt.merchantName ?? receipt.displayTitle
        let day = receipt.transactionDay.flatMap { DayText.date(from: $0, calendar: calendar) }
        detail = [day?.receiptDay, ItemCount.label(receipt.itemCount), receipt.category?.name]
            .compactMap { $0 }
            .joined(separator: " · ")
        amount = receipt.totalAmount.map { Money.text($0, currency: receipt.currencyCode) } ?? "No total"
        status = nil
    }
}
