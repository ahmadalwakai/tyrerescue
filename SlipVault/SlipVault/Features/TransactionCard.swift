import SwiftUI

extension Date {
    var receiptDay: String {
        formatted(.dateTime.day().month(.abbreviated).year().locale(AppLocale.english))
    }
}

/// Merchant, then date, number of items and category, then the total.
struct TransactionCard: View {
    let receipt: Receipt
    @Environment(AppServices.self) var services

    private var firstPage: ReceiptPage? { receipt.orderedPages.first }

    var body: some View {
        let summary = TransactionSummary(receipt)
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
                Text(summary.title).font(.headline)
                Text(summary.detail).font(.subheadline).foregroundStyle(.secondary)
                if let amount = summary.amount {
                    Text(amount).font(.body.weight(.semibold)).monospacedDigit()
                }
            }
            Spacer(minLength: 0)
            if receipt.isFavorite {
                Image(systemName: "star.fill")
                    .foregroundStyle(.yellow)
                    .accessibilityLabel("Favourite")
            }
        }
        .contentShape(Rectangle())
        .accessibilityElement(children: .combine)
    }
}
