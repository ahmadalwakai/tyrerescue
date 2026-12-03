import Foundation
import SwiftData

enum RecognitionState: String {
    case pending, done, failed
}

enum PageKind: String, Sendable {
    case image, pdf
}

@Model
final class Receipt {
    @Attribute(.unique) var id: UUID
    var title: String
    var merchant: String
    /// The date on the receipt. Starts as the day it was added.
    var date: Date
    var createdAt: Date
    var updatedAt: Date
    var notes: String
    var isFavorite: Bool
    /// Exactly what text recognition returned.
    var recognizedText: String
    /// The user's corrected text, kept apart so the recognised text is never lost.
    var editedText: String?
    var recognitionStateRaw: String
    /// SHA-256 of the original files, used to avoid saving the same import twice.
    var contentHash: String
    var category: ReceiptCategory?

    // The transaction read from the receipt. `merchant` above is its merchant
    // name. Everything here is optional: nil means not known.
    /// The purchase date as `yyyy-MM-dd`.
    var transactionDay: String?
    /// `HH:mm`.
    var transactionTime: String?
    /// Amounts are kept as text so they stay exact.
    var subtotalText: String?
    var vatText: String?
    var totalText: String?
    var currencyCode: String?
    var paymentMethod: String?
    var receiptNumber: String?
    /// When the user checked and saved the transaction.
    var reviewedAt: Date?

    @Relationship(deleteRule: .cascade, inverse: \LineItem.receipt)
    var lineItems: [LineItem] = []

    @Relationship(deleteRule: .cascade, inverse: \ReceiptPage.receipt)
    var pages: [ReceiptPage] = []

    init(
        id: UUID = UUID(),
        title: String = "",
        merchant: String = "",
        date: Date = .now,
        createdAt: Date = .now,
        notes: String = "",
        contentHash: String = "",
        recognitionState: RecognitionState = .pending
    ) {
        self.id = id
        self.title = title
        self.merchant = merchant
        self.date = date
        self.createdAt = createdAt
        self.updatedAt = createdAt
        self.notes = notes
        self.isFavorite = false
        self.recognizedText = ""
        self.editedText = nil
        self.recognitionStateRaw = recognitionState.rawValue
        self.contentHash = contentHash
    }

    var recognitionState: RecognitionState {
        get { RecognitionState(rawValue: recognitionStateRaw) ?? .failed }
        set { recognitionStateRaw = newValue.rawValue }
    }

    var text: String { editedText ?? recognizedText }

    var orderedPages: [ReceiptPage] { pages.sorted { $0.index < $1.index } }

    var isPDF: Bool { orderedPages.first?.kind == .pdf }

    var needsReview: Bool { reviewedAt == nil }

    var orderedLineItems: [LineItem] { lineItems.sorted { $0.index < $1.index } }

    var itemCount: Int { ItemCount.of(lineItems.map(\.quantity)) }

    var subtotal: Decimal? { Money.fromStored(subtotalText) }
    var vatAmount: Decimal? { Money.fromStored(vatText) }
    var totalAmount: Decimal? { Money.fromStored(totalText) }

    var merchantName: String? { merchant.isEmpty ? nil : merchant }

    /// The saved transaction. Values that are not known are nil.
    var transaction: TransactionValues {
        TransactionValues(
            merchantName: merchantName,
            day: transactionDay,
            time: transactionTime,
            subtotal: subtotal,
            vatAmount: vatAmount,
            totalAmount: totalAmount,
            currency: currencyCode,
            paymentMethod: paymentMethod,
            receiptNumber: receiptNumber,
            lineItems: orderedLineItems.map(\.values)
        )
    }

    var displayTitle: String {
        if !title.isEmpty { return title }
        if !merchant.isEmpty { return merchant }
        return "Untitled Receipt"
    }
}

/// One stored file of a receipt: a scanned or imported image, or a whole PDF.
/// Only file names are stored; the folder is derived from the receipt's id, so
/// references survive app updates that move the app's container.
@Model
final class ReceiptPage {
    var index: Int
    var kindRaw: String
    var originalFile: String
    var enhancedFile: String?
    var receipt: Receipt?

    init(index: Int, kind: PageKind, originalFile: String, enhancedFile: String?) {
        self.index = index
        self.kindRaw = kind.rawValue
        self.originalFile = originalFile
        self.enhancedFile = enhancedFile
    }

    var kind: PageKind { PageKind(rawValue: kindRaw) ?? .image }
}
