import Foundation
import SwiftData

/// A page ready to be stored.
struct DraftPage: Sendable {
    var kind: PageKind
    var originalData: Data
    var originalExtension: String
    var enhancedData: Data?
}

/// A scan or import that has not been saved yet. Saving the same draft again
/// returns the receipt it made the first time.
struct ReceiptDraft: Sendable {
    var id = UUID()
    var pages: [DraftPage]
    var contentHash: String
}

/// The editable details of a receipt.
struct ReceiptFields: Equatable {
    var title = ""
    var merchant = ""
    var date = Date.now
    var categoryID: UUID?
    var notes = ""

    init() {}

    init(_ receipt: Receipt) {
        title = receipt.title
        merchant = receipt.merchant
        date = receipt.date
        categoryID = receipt.category?.id
        notes = receipt.notes
    }
}

enum LibraryError: LocalizedError, Equatable {
    case noPages
    case emptyCategoryName
    case duplicateCategoryName

    var errorDescription: String? {
        switch self {
        case .noPages: "There are no pages to save."
        case .emptyCategoryName: "Enter a category name."
        case .duplicateCategoryName: "A category with that name already exists."
        }
    }
}

/// All changes to stored receipts and categories go through here.
@MainActor
struct ReceiptLibrary {
    enum SaveResult {
        case created(Receipt)
        case alreadySaved(Receipt)

        var receipt: Receipt {
            switch self {
            case .created(let receipt), .alreadySaved(let receipt): receipt
            }
        }
    }

    let context: ModelContext
    let files: ReceiptFileStore

    // MARK: Reading

    func receipt(id: UUID) throws -> Receipt? {
        var descriptor = FetchDescriptor<Receipt>(predicate: #Predicate { $0.id == id })
        descriptor.fetchLimit = 1
        return try context.fetch(descriptor).first
    }

    func receipt(contentHash: String) throws -> Receipt? {
        guard !contentHash.isEmpty else { return nil }
        var descriptor = FetchDescriptor<Receipt>(predicate: #Predicate { $0.contentHash == contentHash })
        descriptor.fetchLimit = 1
        return try context.fetch(descriptor).first
    }

    func allReceipts() throws -> [Receipt] {
        try context.fetch(FetchDescriptor<Receipt>())
    }

    func category(id: UUID?) throws -> ReceiptCategory? {
        guard let id else { return nil }
        var descriptor = FetchDescriptor<ReceiptCategory>(predicate: #Predicate { $0.id == id })
        descriptor.fetchLimit = 1
        return try context.fetch(descriptor).first
    }

    // MARK: Receipts

    func save(_ draft: ReceiptDraft, now: Date = .now) throws -> SaveResult {
        if let existing = try receipt(id: draft.id) ?? receipt(contentHash: draft.contentHash) {
            return .alreadySaved(existing)
        }
        guard !draft.pages.isEmpty else { throw LibraryError.noPages }

        var pages: [ReceiptPage] = []
        let staging = try files.makeStagingFolder()
        do {
            for (index, page) in draft.pages.enumerated() {
                let original = "page-\(index + 1)-original.\(page.originalExtension)"
                try files.write(page.originalData, named: original, in: staging)
                var enhanced: String?
                if let data = page.enhancedData {
                    enhanced = "page-\(index + 1)-enhanced.jpg"
                    try files.write(data, named: "page-\(index + 1)-enhanced.jpg", in: staging)
                }
                pages.append(ReceiptPage(index: index, kind: page.kind, originalFile: original, enhancedFile: enhanced))
            }
            try files.commit(staging, as: draft.id)
        } catch {
            files.discard(staging)
            throw error
        }

        let receipt = Receipt(id: draft.id, date: now, createdAt: now, contentHash: draft.contentHash)
        context.insert(receipt)
        receipt.pages = pages
        do {
            try context.save()
        } catch {
            context.rollback()
            files.removeFolder(for: draft.id)
            throw error
        }
        return .created(receipt)
    }

    /// A receipt typed in by hand, with no files. The id comes from the form, so
    /// saving the form twice makes one receipt.
    @discardableResult
    func createManual(id: UUID, fields: ReceiptFields) throws -> Receipt {
        if let existing = try receipt(id: id) { return existing }
        let receipt = Receipt(id: id, recognitionState: .done)
        context.insert(receipt)
        try apply(fields, to: receipt)
        try commit()
        return receipt
    }

    func update(_ receipt: Receipt, with fields: ReceiptFields) throws {
        try apply(fields, to: receipt)
        try commit()
    }

    private func apply(_ fields: ReceiptFields, to receipt: Receipt) throws {
        receipt.title = fields.title.trimmingCharacters(in: .whitespacesAndNewlines)
        receipt.merchant = fields.merchant.trimmingCharacters(in: .whitespacesAndNewlines)
        receipt.date = fields.date
        receipt.notes = fields.notes
        receipt.category = try category(id: fields.categoryID)
        receipt.updatedAt = .now
    }

    func toggleFavorite(_ receipt: Receipt) throws {
        receipt.isFavorite.toggle()
        try commit()
    }

    /// Stores the user's correction. Text equal to the recognised text counts as
    /// no correction.
    func setEditedText(_ text: String, for receipt: Receipt) throws {
        receipt.editedText = text == receipt.recognizedText ? nil : text
        receipt.updatedAt = .now
        try commit()
    }

    func useRecognizedText(for receipt: Receipt) throws {
        receipt.editedText = nil
        receipt.updatedAt = .now
        try commit()
    }

    func delete(_ receipt: Receipt) throws {
        let id = receipt.id
        try files.moveToTrash(id)
        context.delete(receipt)
        do {
            try context.save()
        } catch {
            context.rollback()
            try? files.restoreFromTrash(id)
            throw error
        }
        files.emptyTrash(id)
    }

    func recoverInterruptedChanges() {
        // Without the list of receipts nothing is touched: guessing could delete files.
        guard let receipts = try? allReceipts() else { return }
        files.recover(existingIDs: Set(receipts.map(\.id)))
    }

    func commit() throws {
        do {
            try context.save()
        } catch {
            context.rollback()
            throw error
        }
    }

    // MARK: Categories

    func categories() throws -> [ReceiptCategory] {
        try context.fetch(FetchDescriptor<ReceiptCategory>(sortBy: [SortDescriptor(\.name)]))
    }

    private func validatedName(_ name: String, excluding id: UUID? = nil) throws -> String {
        let trimmed = name.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { throw LibraryError.emptyCategoryName }
        let taken = try categories().contains {
            $0.id != id && $0.name.compare(trimmed, options: .caseInsensitive) == .orderedSame
        }
        guard !taken else { throw LibraryError.duplicateCategoryName }
        return trimmed
    }

    @discardableResult
    func addCategory(named name: String) throws -> ReceiptCategory {
        let category = ReceiptCategory(name: try validatedName(name))
        context.insert(category)
        try commit()
        return category
    }

    func rename(_ category: ReceiptCategory, to name: String) throws {
        category.name = try validatedName(name, excluding: category.id)
        try commit()
    }

    func delete(_ category: ReceiptCategory) throws {
        for receipt in category.receipts {
            receipt.category = nil
        }
        context.delete(category)
        try commit()
    }

    /// Adds the starter categories on the first launch only, so deleted ones stay
    /// deleted.
    func seedDefaultCategories(
        defaults: UserDefaults = .standard, folder: String = LibraryRegistry.original
    ) throws {
        // Once for each account's library.
        let key = folder == LibraryRegistry.original ? "didSeedCategories" : "didSeedCategories.\(folder)"
        guard !defaults.bool(forKey: key) else { return }
        if try categories().isEmpty {
            for name in ReceiptCategory.defaultNames {
                context.insert(ReceiptCategory(name: name))
            }
            try commit()
        }
        defaults.set(true, forKey: key)
    }
}
