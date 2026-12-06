import SwiftUI

extension Date {
    var receiptDay: String {
        formatted(.dateTime.day().month(.abbreviated).year().locale(AppLocale.english))
    }
}

/// Merchant, then date, number of items and category, with the total on the
/// right. A receipt still to be checked shows what its text says, marked.
struct TransactionCard: View {
    let receipt: Receipt
    @Environment(AppServices.self) var services
    /// What a receipt still to be checked reads as. Read off the main thread:
    /// the text of a long PDF takes a while.
    @State private var reading: ParsedReceipt?

    private var firstPage: ReceiptPage? { receipt.orderedPages.first }

    var body: some View {
        let summary = TransactionSummary(receipt, reading: receipt.needsReview ? reading : nil)
        HStack(spacing: 12) {
            Group {
                if let page = firstPage {
                    FileImage(
                        url: services.files.url(for: receipt.id, file: page.enhancedFile ?? page.originalFile),
                        kind: page.kind,
                        maxPixel: 200,
                        contentMode: .fill
                    )
                } else {
                    Image(systemName: "square.and.pencil").foregroundStyle(.secondary)
                }
            }
            .frame(width: 48, height: 60)
            .background(.quaternary)
            .clipShape(RoundedRectangle(cornerRadius: 6))
            .accessibilityHidden(true)

            VStack(alignment: .leading, spacing: 3) {
                // The total sits on the merchant's line when both fit whole,
                // and under it otherwise, so neither is squeezed or cut.
                ViewThatFits(in: .horizontal) {
                    HStack(alignment: .firstTextBaseline, spacing: 8) {
                        Text(summary.title).font(.headline)
                        Spacer(minLength: 0)
                        if let amount = summary.amount {
                            amountText(amount).lineLimit(1)
                        }
                    }
                    VStack(alignment: .leading, spacing: 3) {
                        Text(summary.title).font(.headline)
                        if let amount = summary.amount {
                            amountText(amount)
                        }
                    }
                }
                Text(summary.detail).font(.subheadline).foregroundStyle(.secondary)
                if let status = summary.status {
                    HStack(spacing: 4) {
                        Image(systemName: "exclamationmark.circle.fill")
                            .foregroundStyle(.orange)
                            .accessibilityHidden(true)
                        Text(status).foregroundStyle(.secondary)
                    }
                    .font(.caption.weight(.semibold))
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            if receipt.isFavorite {
                Image(systemName: "star.fill")
                    .foregroundStyle(.yellow)
                    .accessibilityLabel("Favourite")
            }
        }
        .contentShape(Rectangle())
        .accessibilityElement(children: .combine)
        .task(id: readingKey) { await read() }
    }

    private func amountText(_ amount: String) -> some View {
        Text(amount).font(.body.weight(.semibold)).monospacedDigit()
    }

    /// Changes with anything the reading depends on.
    private var readingKey: String {
        guard receipt.needsReview else { return "" }
        return [
            receipt.text, receipt.merchant, String(receipt.date.timeIntervalSinceReferenceDate),
            receipt.category?.id.uuidString ?? ""
        ].joined(separator: "\u{1F}")
    }

    private func read() async {
        guard receipt.needsReview else {
            reading = nil
            return
        }
        let text = receipt.text
        let parsed = await Task.detached(priority: .utility) { ReceiptParser.parse(text) }.value
        guard !Task.isCancelled else { return }
        reading = try? services.transactions.cardReading(for: receipt, parsed: parsed)
    }
}
