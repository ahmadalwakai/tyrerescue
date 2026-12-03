import Foundation

enum ReceiptSort: String, CaseIterable, Identifiable {
    case newest, oldest

    var id: Self { self }
    var label: String { self == .newest ? "Newest First" : "Oldest First" }
}

enum DateFilter: String, CaseIterable, Identifiable {
    case all, thisMonth, lastMonth, thisYear, custom

    var id: Self { self }

    var label: String {
        switch self {
        case .all: "All Time"
        case .thisMonth: "This Month"
        case .lastMonth: "Last Month"
        case .thisYear: "This Year"
        case .custom: "Custom Range"
        }
    }
}

/// Search, filters and sort order for the receipt list.
struct ReceiptQuery: Equatable {
    var searchText = ""
    var categoryID: UUID?
    var dateFilter = DateFilter.all
    var from = Calendar.current.date(byAdding: .month, value: -1, to: .now) ?? .now
    var to = Date.now
    var favoritesOnly = false
    var sort = ReceiptSort.newest

    var hasFilters: Bool { categoryID != nil || dateFilter != .all || favoritesOnly }

    func apply(to receipts: [Receipt], calendar: Calendar = .current, now: Date = .now) -> [Receipt] {
        let term = searchText.trimmingCharacters(in: .whitespacesAndNewlines)
        return receipts
            .filter { receipt in
                (!favoritesOnly || receipt.isFavorite)
                    && (categoryID == nil || receipt.category?.id == categoryID)
                    && includes(receipt.date, calendar: calendar, now: now)
                    && (term.isEmpty || matches(receipt, term))
            }
            .sorted { first, second in
                let a = (first.date, first.createdAt)
                let b = (second.date, second.createdAt)
                return sort == .newest ? a > b : a < b
            }
    }

    private func matches(_ receipt: Receipt, _ term: String) -> Bool {
        let fields = [receipt.merchant, receipt.title, receipt.text, receipt.notes, receipt.receiptNumber ?? ""]
        return (fields + receipt.lineItems.map(\.name))
            .contains { $0.localizedStandardContains(term) }
    }

    func includes(_ date: Date, calendar: Calendar, now: Date) -> Bool {
        switch dateFilter {
        case .all:
            return true
        case .thisMonth:
            return calendar.isDate(date, equalTo: now, toGranularity: .month)
        case .lastMonth:
            guard let previous = calendar.date(byAdding: .month, value: -1, to: now) else { return false }
            return calendar.isDate(date, equalTo: previous, toGranularity: .month)
        case .thisYear:
            return calendar.isDate(date, equalTo: now, toGranularity: .year)
        case .custom:
            let start = calendar.startOfDay(for: from)
            guard let end = calendar.date(byAdding: .day, value: 1, to: calendar.startOfDay(for: to)) else { return false }
            return date >= start && date < end
        }
    }
}
