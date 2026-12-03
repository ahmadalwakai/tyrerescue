import SwiftUI

extension Date {
    var receiptDay: String {
        formatted(.dateTime.day().month(.abbreviated).year().locale(AppLocale.english))
    }
}

struct ReceiptRow: View {
    let receipt: Receipt
    @Environment(AppServices.self) var services

    private var firstPage: ReceiptPage? { receipt.orderedPages.first }

    private var detail: String {
        [receipt.date.receiptDay, receipt.category?.name].compactMap { $0 }.joined(separator: " · ")
    }

    var body: some View {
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

            VStack(alignment: .leading, spacing: 2) {
                Text(receipt.displayTitle).font(.headline)
                if !receipt.merchant.isEmpty, receipt.merchant != receipt.displayTitle {
                    Text(receipt.merchant).font(.subheadline)
                }
                Text(detail).font(.subheadline).foregroundStyle(.secondary)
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
