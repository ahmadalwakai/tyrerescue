import Foundation
import SwiftData

/// A stored product line. Amounts are kept as text so they stay exact.
@Model
final class LineItem {
    var index: Int
    var name: String
    var quantityText: String
    var unitPriceText: String?
    var totalPriceText: String
    var receipt: Receipt?

    init(index: Int, values: LineItemValues) {
        self.index = index
        self.name = values.name
        self.quantityText = Money.stored(values.quantity) ?? "1"
        self.unitPriceText = Money.stored(values.unitPrice)
        self.totalPriceText = Money.stored(values.totalPrice) ?? "0"
    }

    var quantity: Decimal { Money.fromStored(quantityText) ?? 1 }
    var unitPrice: Decimal? { Money.fromStored(unitPriceText) }
    var totalPrice: Decimal { Money.fromStored(totalPriceText) ?? 0 }

    var values: LineItemValues {
        LineItemValues(name: name, quantity: quantity, unitPrice: unitPrice, totalPrice: totalPrice)
    }
}
