import Foundation
import SwiftData

/// The "Category" model. It is not called `Category` because the Objective-C
/// runtime already has a type of that name.
@Model
final class ReceiptCategory {
    @Attribute(.unique) var id: UUID
    var name: String
    var createdAt: Date

    @Relationship(deleteRule: .nullify, inverse: \Receipt.category)
    var receipts: [Receipt] = []

    init(id: UUID = UUID(), name: String, createdAt: Date = .now) {
        self.id = id
        self.name = name
        self.createdAt = createdAt
    }

    static let defaultNames = ["Fuel", "Tyres & Parts", "Tools & Equipment", "Vehicle", "Meals", "Office", "Travel", "Other"]
}
