import Foundation

/// A small wrapper over NSRegularExpression. Patterns are fixed in the source,
/// so a bad one is a programming error.
struct Pattern: @unchecked Sendable {
    private let regex: NSRegularExpression

    init(_ pattern: String, caseSensitive: Bool = false) {
        // swiftlint:disable:next force_try
        regex = try! NSRegularExpression(pattern: pattern, options: caseSensitive ? [] : [.caseInsensitive])
    }

    struct Match {
        let range: Range<String.Index>
        let groups: [String?]

        subscript(_ index: Int) -> String? { groups[index] }
    }

    func matches(_ text: String) -> Bool {
        first(text) != nil
    }

    func first(_ text: String) -> Match? {
        all(text).first
    }

    func all(_ text: String) -> [Match] {
        regex.matches(in: text, range: NSRange(text.startIndex..., in: text)).compactMap { result in
            guard let range = Range(result.range, in: text) else { return nil }
            let groups = (0..<result.numberOfRanges).map { index in
                Range(result.range(at: index), in: text).map { String(text[$0]) }
            }
            return Match(range: range, groups: groups)
        }
    }
}

/// A money amount found in a line of text.
struct FoundAmount: Equatable {
    var value: Decimal
    /// Only when the line says which currency it is.
    var currency: String?
    var range: Range<String.Index>
}

enum AmountScanner {
    /// Codes are matched with their capitals, so that words such as "try" are not.
    static let codes = "GBP|EUR|USD|CHF|SEK|NOK|DKK|PLN|AED|SAR|IQD|TRY|CAD|AUD|NZD|INR|JPY|CNY|ZAR|KWD|QAR|JOD"
    private static let marks = "US\\$|C\\$|A\\$|£|€|\\$|₺|₹|₩|¥|" + codes

    static let number = "\\d{1,3}(?:,\\d{3})+(?:\\.\\d{2})?|\\d{1,3}(?:\\.\\d{3})+,\\d{2}|\\d+[.,]\\d{2}"

    /// Not part of a longer number, a date, a percentage or a measurement.
    private static let amount = Pattern(
        "(?<![0-9][.,:/])(?<![A-Za-z0-9])(-\\s?)?(?:(\(marks))\\s?)?(-)?(\(number))(?![0-9]|[.,/:][0-9])"
            + "(?!\\s?%)(?!\\s?(?i:kg|g|ml|l|ltr|litres?|mm|cm|m)\\b)(\\s?-(?![0-9]))?",
        caseSensitive: true
    )
    private static let suffix = Pattern("^\\s?(£|€|₺|₹|₩|(?:\(codes))(?![A-Za-z]))", caseSensitive: true)

    static func currency(for mark: String?) -> String? {
        switch mark {
        case nil, "$"?, "¥"?: nil // These don't say which currency.
        case "£"?: "GBP"
        case "€"?: "EUR"
        case "₺"?: "TRY"
        case "₹"?: "INR"
        case "₩"?: "KRW"
        case "US$"?: "USD"
        case "C$"?: "CAD"
        case "A$"?: "AUD"
        default: mark
        }
    }

    static func amounts(in line: String) -> [FoundAmount] {
        amount.all(line).compactMap { match in
            guard let digits = match[4], var value = decimal(digits) else { return nil }
            if match[1] != nil || match[3] != nil || match[5] != nil { value = -value }
            var range = match.range
            var code = currency(for: match[2])
            let rest = String(line[range.upperBound...])
            if let after = suffix.first(rest) {
                code = code ?? currency(for: after[1])
                let length = rest.distance(from: rest.startIndex, to: after.range.upperBound)
                range = range.lowerBound..<line.index(range.upperBound, offsetBy: length)
            }
            return FoundAmount(value: value, currency: code, range: range)
        }
    }

    /// Reads "1,234.50", "1.234,50", "12,50" and "12.5".
    static func decimal(_ text: String) -> Decimal? {
        var digits = text
        if Pattern("^\\d{1,3}(,\\d{3})+(\\.\\d+)?$").matches(digits) {
            digits = digits.replacingOccurrences(of: ",", with: "")
        } else if Pattern("^\\d{1,3}(\\.\\d{3})+,\\d{1,3}$").matches(digits) {
            digits = digits.replacingOccurrences(of: ".", with: "").replacingOccurrences(of: ",", with: ".")
        } else if Pattern("^\\d+,\\d{1,3}$").matches(digits) {
            digits = digits.replacingOccurrences(of: ",", with: ".")
        }
        guard Pattern("^\\d+(\\.\\d+)?$").matches(digits) else { return nil }
        return Decimal(string: digits, locale: Money.posix)
    }

    /// What a user typed into an amount field: an amount, with an optional sign
    /// and currency symbol. Nil when it is not a number.
    static func typed(_ text: String) -> Decimal? {
        var cleaned = text.replacingOccurrences(of: " ", with: "")
        for mark in ["£", "€", "$"] {
            cleaned = cleaned.replacingOccurrences(of: mark, with: "")
        }
        let isNegative = cleaned.hasPrefix("-")
        if isNegative { cleaned.removeFirst() }
        return decimal(cleaned).map { isNegative ? -$0 : $0 }
    }
}
