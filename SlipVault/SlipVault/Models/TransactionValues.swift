import Foundation

/// One product line of a receipt.
struct LineItemValues: Equatable, Sendable {
    var name: String
    var quantity: Decimal = 1
    var unitPrice: Decimal?
    var totalPrice: Decimal
}

/// The structured data of a purchase. A value that is not known is nil: nothing
/// is estimated or filled in.
struct TransactionValues: Equatable, Sendable {
    var merchantName: String?
    /// The calendar day printed on the receipt, as `yyyy-MM-dd`.
    var day: String?
    /// The time printed on the receipt, as `HH:mm`.
    var time: String?
    var subtotal: Decimal?
    var vatAmount: Decimal?
    var totalAmount: Decimal?
    /// ISO 4217 code.
    var currency: String?
    var paymentMethod: String?
    var receiptNumber: String?
    var lineItems: [LineItemValues] = []

    var itemCount: Int { ItemCount.of(lineItems.map(\.quantity)) }
}

enum ItemCount {
    /// Whole quantities are counted unit by unit. A weighed or measured line,
    /// such as 0.452 kg, is one item.
    static func of(_ quantities: [Decimal]) -> Int {
        quantities.reduce(0) { count, quantity in
            var value = quantity
            var rounded = Decimal()
            NSDecimalRound(&rounded, &value, 0, .down)
            guard rounded == quantity, quantity >= 1, quantity <= 10_000 else { return count + 1 }
            return count + NSDecimalNumber(decimal: quantity).intValue
        }
    }

    static func label(_ count: Int) -> String {
        switch count {
        case 0: "No items listed"
        case 1: "1 item"
        default: "\(count) items"
        }
    }
}

/// Calendar days without a time zone, so a receipt keeps its printed date.
enum DayText {
    static func string(from date: Date, calendar: Calendar = .current) -> String {
        let parts = gregorian(calendar).dateComponents([.year, .month, .day], from: date)
        return String(format: "%04d-%02d-%02d", parts.year ?? 0, parts.month ?? 0, parts.day ?? 0)
    }

    /// Noon of that day, or nil for a day that does not exist.
    static func date(from text: String, calendar: Calendar = .current) -> Date? {
        let parts = text.split(separator: "-").compactMap { Int($0) }
        guard parts.count == 3 else { return nil }
        return date(year: parts[0], month: parts[1], day: parts[2], calendar: calendar)
    }

    static func date(year: Int, month: Int, day: Int, calendar: Calendar = .current) -> Date? {
        let calendar = gregorian(calendar)
        let components = DateComponents(year: year, month: month, day: day, hour: 12)
        guard let date = calendar.date(from: components) else { return nil }
        let check = calendar.dateComponents([.year, .month, .day], from: date)
        return check.year == year && check.month == month && check.day == day ? date : nil
    }

    private static func gregorian(_ calendar: Calendar) -> Calendar {
        var gregorian = Calendar(identifier: .gregorian)
        gregorian.timeZone = calendar.timeZone
        return gregorian
    }
}

enum Money {
    static let posix = Locale(identifier: "en_US_POSIX")

    /// Offered in the editor. Any other detected code is offered too.
    static let commonCurrencies = ["GBP", "EUR", "USD", "AED", "AUD", "CAD", "CHF", "IQD", "JPY", "SAR", "TRY"]

    private static func fractionDigits(_ currency: String?) -> Int {
        switch currency {
        case "JPY", "KRW", "IQD": 0
        case "KWD", "JOD", "BHD", "OMR": 3
        default: 2
        }
    }

    private static func formatter(_ currency: String?, grouping: Bool) -> NumberFormatter {
        let formatter = NumberFormatter()
        formatter.locale = Locale(identifier: "en_GB")
        formatter.numberStyle = .decimal
        formatter.usesGroupingSeparator = grouping
        formatter.minimumFractionDigits = fractionDigits(currency)
        formatter.maximumFractionDigits = max(3, fractionDigits(currency))
        return formatter
    }

    /// "126.21 GBP"
    static func text(_ amount: Decimal, currency: String?) -> String {
        let number = formatter(currency, grouping: true).string(from: amount as NSDecimalNumber) ?? "\(amount)"
        return [number, currency].compactMap { $0 }.joined(separator: " ")
    }

    /// For a text field: "1234.50".
    static func fieldText(_ amount: Decimal?, currency: String?) -> String {
        guard let amount else { return "" }
        return formatter(currency, grouping: false).string(from: amount as NSDecimalNumber) ?? "\(amount)"
    }

    /// Exact text for storage.
    static func stored(_ amount: Decimal?) -> String? {
        amount.map { NSDecimalNumber(decimal: $0).description(withLocale: posix) }
    }

    static func fromStored(_ text: String?) -> Decimal? {
        text.flatMap { Decimal(string: $0, locale: posix) }
    }
}
