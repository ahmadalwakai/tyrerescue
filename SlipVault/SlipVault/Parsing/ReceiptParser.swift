import Foundation

struct ParsedReceipt: Equatable {
    var values = TransactionValues()
    /// The name of a built-in category, when the rules settle on one.
    var categoryName: String?
}

/// Reads structured data out of recognised receipt text with fixed rules. No
/// model is involved. What the text does not clearly say is left empty.
enum ReceiptParser {
    static func parse(_ text: String, now: Date = .now, calendar: Calendar = .current) -> ParsedReceipt {
        // Reading order is kept; only runs of spaces are collapsed.
        let lines = text.components(separatedBy: .newlines)
            .map { $0.split(whereSeparator: \.isWhitespace).joined(separator: " ") }
            .filter { !$0.isEmpty }
        let kinds = lines.map(LineKind.init)

        var values = TransactionValues()
        values.merchantName = merchant(lines)
        values.currency = currency(lines, kinds)
        let printed = date(lines, currency: values.currency, now: now, calendar: calendar)
        values.day = printed?.day
        values.time = time(lines, dateLine: printed?.line)
        values.receiptNumber = receiptNumber(lines)
        values.paymentMethod = paymentMethod(lines)
        values.lineItems = lineItems(lines, kinds, merchant: values.merchantName)
        values.subtotal = subtotal(lines, kinds)
        values.vatAmount = vatAmount(lines, kinds)
        values.totalAmount = total(lines, kinds, values: values)

        return ParsedReceipt(
            values: values,
            categoryName: CategoryRules.category(
                merchant: values.merchantName, items: values.lineItems.map(\.name)
            )
        )
    }

    // MARK: - Lines

    struct LineKind {
        private static let subtotalWords = Pattern(
            "sub[ -]?total|net total|total net|net amount|total (?:ex|excl|excluding)\\b|total before (?:vat|tax)"
        )
        private static let totalWords = Pattern(
            "\\b(?:total|amount due|balance due|to pay|amount payable)\\b"
        )
        private static let notTheTotal = Pattern(
            "total (?:items?|qty|quantity|number|savings?|saved|discount|points|vat|tax|includes|included)\\b"
                + "|(?:vat|tax|savings?|discount|items?) total|number of items|no\\.? of items"
        )
        private static let strongWords = Pattern(
            // Not "balance due": after a deposit it is only what is left.
            "grand total|total to pay|amount due|total due|amount payable|\\bto pay\\b"
        )
        private static let vatWords = Pattern(
            "^(?:total )?(?:vat|tax)\\b|\\b(?:vat|tax) (?:@|at |amount|total|\\d)|total (?:vat|tax)\\b"
                + "|\\bincl?(?:udes|uded|\\.)? (?:vat|tax)\\b"
        )
        private static let vatRegistration = Pattern("(?:vat|tax) ?(?:no\\b|reg|number|#|id\\b)")
        private static let includingVAT = Pattern("total.{0,6}\\b(?:inc|incl|including)\\b")
        private static let paymentWords = Pattern(
            "^(?:cash|card|change|tendered|paid|payment)\\b|\\b(?:visa|mastercard|master card|amex|american express"
                + "|maestro|contactless|debit card|credit card|apple pay|google pay|card payment|cash tendered|amount tendered)\\b"
        )

        let isSubtotal: Bool
        let isTotal: Bool
        let isStrongTotal: Bool
        let isVAT: Bool
        let isPayment: Bool

        init(_ line: String) {
            // Matching only: the stored text is never changed.
            let words = line.lowercased().replacingOccurrences(of: "t0tal", with: "total")
            isSubtotal = Self.subtotalWords.matches(words)
            isTotal = !isSubtotal && Self.totalWords.matches(words) && !Self.notTheTotal.matches(words)
            isStrongTotal = isTotal && Self.strongWords.matches(words)
            isVAT = !isSubtotal && Self.vatWords.matches(words)
                && !Self.vatRegistration.matches(words) && !Self.includingVAT.matches(words)
            isPayment = Self.paymentWords.matches(words)
        }
    }

    /// The amount belonging to a labelled line: on the line itself, or alone on
    /// the next one.
    private static func labelledAmount(_ lines: [String], at index: Int) -> FoundAmount? {
        if let amount = AmountScanner.amounts(in: lines[index]).last { return amount }
        guard index + 1 < lines.count else { return nil }
        let next = lines[index + 1]
        let amounts = AmountScanner.amounts(in: next)
        guard amounts.count == 1, let amount = amounts.first, isOnlyMarks(next, around: amount.range) else { return nil }
        return amount
    }

    private static func isOnlyMarks(_ line: String, around range: Range<String.Index>) -> Bool {
        !(line[..<range.lowerBound] + line[range.upperBound...]).contains(where: \.isLetter)
    }

    // MARK: - Merchant

    private static let notAMerchant = Pattern(
        "^(?:sales |vat |tax |card )?(?:receipt|invoice)\\b|\\b(?:customer|merchant|cardholder) copy\\b|^welcome$"
            + "|thank you|^(?:copy|duplicate|order)\\b|www\\.|https?:|@|\\.co\\.uk|\\.com\\b|\\b(?:tel|phone|fax)\\b"
            + "|\\b(?:vat|tax) ?(?:no|reg|number)"
    )
    private static let address = Pattern(
        "\\d.*\\b(?:road|rd|street|st|lane|avenue|ave|unit|drive|way|close|estate|park|house|floor)\\b"
            + "|\\b(?:unit|suite) ?\\d|\\b[A-Z]{1,2}\\d[A-Z\\d]? ?\\d[A-Z]{2}\\b|\\d{3,}[ -]?\\d{3,}"
    )

    private static func merchant(_ lines: [String]) -> String? {
        for line in lines.prefix(5) {
            var candidate = line
            if candidate.lowercased().hasPrefix("welcome to ") {
                candidate = String(candidate.dropFirst("welcome to ".count))
            }
            candidate = candidate.trimmingCharacters(in: CharacterSet(charactersIn: " *-=_.:#|"))
            let letters = candidate.filter(\.isLetter).count
            guard letters >= 3, letters * 2 >= candidate.filter({ !$0.isWhitespace }).count, candidate.count <= 60,
                  !notAMerchant.matches(candidate), !address.matches(candidate),
                  AmountScanner.amounts(in: candidate).isEmpty
            else { continue }
            return candidate
        }
        return nil
    }

    // MARK: - Currency

    private static let codeAlone = Pattern("(?<![A-Za-z])(\(AmountScanner.codes))(?![A-Za-z])", caseSensitive: true)

    /// Only what the receipt says: a symbol or a code. The total's line wins when
    /// there is more than one.
    private static func currency(_ lines: [String], _ kinds: [LineKind]) -> String? {
        var all: Set<String> = []
        var onTotal: Set<String> = []
        for (line, kind) in zip(lines, kinds) {
            var found = AmountScanner.amounts(in: line).compactMap(\.currency)
            if kind.isTotal || line.lowercased().hasPrefix("currency") {
                found += codeAlone.all(line).compactMap { $0[1] }
                if line.contains("£") { found.append("GBP") }
                if line.contains("€") { found.append("EUR") }
            }
            all.formUnion(found)
            if kind.isTotal { onTotal.formUnion(found) }
        }
        if onTotal.count == 1 { return onTotal.first }
        return all.count == 1 ? all.first : nil
    }

    // MARK: - Date and time

    private static let monthName = "(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?"
        + "|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)(?![a-z])"
    private static let yearFirst = Pattern("(?<!\\d)(20\\d{2})[-/.](\\d{1,2})[-/.](\\d{1,2})(?!\\d)")
    private static let numeric = Pattern("(?<![\\d.])(\\d{1,2})([-/.])(\\d{1,2})\\2(20\\d{2}|\\d{2})(?!\\d|\\.\\d)")
    private static let dayMonthName = Pattern(
        "(?<!\\d)(\\d{1,2})(?:st|nd|rd|th)?[ -]*\(monthName)\\.?[ ,'-]*(20\\d{2}|\\d{2})(?![\\d:])"
    )
    private static let monthNameDay = Pattern(
        "(?<![a-z])\(monthName)\\.? (\\d{1,2})(?:st|nd|rd|th)?,? (20\\d{2})(?!\\d)"
    )
    private static let notThePurchaseDate = Pattern(
        "\\b(?:exp|expiry|expires|valid|best before|use by|return(?:s)? (?:by|until)|offer ends|member since)\\b"
    )

    private static func month(_ name: String) -> Int {
        let names = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"]
        return (names.firstIndex(of: String(name.lowercased().prefix(3))) ?? -1) + 1
    }

    /// The value of digits matched by `\d`. That also matches the digits of other
    /// scripts, such as ٣١ in a PDF's text, which `Int(_:)` refuses.
    private static func number(_ digits: String?) -> Int? {
        guard let digits, !digits.isEmpty, digits.unicodeScalars.count <= 9 else { return nil }
        var value = 0
        for scalar in digits.unicodeScalars {
            guard scalar.properties.numericType == .decimal, let digit = scalar.properties.numericValue
            else { return nil }
            value = value * 10 + Int(digit)
        }
        return value
    }

    private static func days(in line: String, currency: String?, calendar: Calendar) -> [Date] {
        var dates: [Date] = []
        func add(_ year: Int?, _ month: Int?, _ day: Int?) {
            guard let year, let month, let day,
                  let date = DayText.date(year: year < 100 ? 2000 + year : year, month: month, day: day, calendar: calendar)
            else { return }
            dates.append(date)
        }
        for match in yearFirst.all(line) {
            add(number(match[1]), number(match[2]), number(match[3]))
        }
        for match in numeric.all(line) {
            guard let first = number(match[1]), let second = number(match[3]) else { continue }
            // Day first, as in Britain, unless the numbers or a dollar receipt
            // say the month comes first.
            let monthFirst = second > 12 || (currency == "USD" && first <= 12)
            if monthFirst {
                add(number(match[4]), first, second)
            } else {
                add(number(match[4]), second, first)
            }
        }
        for match in dayMonthName.all(line) {
            add(number(match[3]), match[2].map(month), number(match[1]))
        }
        for match in monthNameDay.all(line) {
            add(number(match[3]), match[1].map(month), number(match[2]))
        }
        return dates
    }

    private static func date(
        _ lines: [String], currency: String?, now: Date, calendar: Calendar
    ) -> (day: String, line: Int)? {
        let latest = calendar.date(byAdding: .day, value: 1, to: now) ?? now
        var first: (day: String, line: Int)?
        for (index, line) in lines.enumerated() where !notThePurchaseDate.matches(line) {
            // A receipt cannot be from the future.
            guard let date = days(in: line, currency: currency, calendar: calendar).first(where: { $0 <= latest })
            else { continue }
            let found = (day: DayText.string(from: date, calendar: calendar), line: index)
            if line.lowercased().contains("date") { return found }
            if first == nil { first = found }
        }
        return first
    }

    private static let clock = Pattern("(?<![\\d:])([01]?\\d|2[0-3]):([0-5]\\d)(?::[0-5]\\d)?(?: ?([ap])\\.?m\\.?)?(?![\\d:])")
    private static let openingHours = Pattern("\\b(?:open|opening|hours)\\b")

    private static func time(_ lines: [String], dateLine: Int?) -> String? {
        func time(at index: Int) -> String? {
            let line = lines[index]
            let matches = clock.all(line)
            // Two times on a line are a range, such as opening hours.
            guard matches.count == 1, let match = matches.first, !openingHours.matches(line),
                  var hour = number(match[1]), let minute = number(match[2]) else { return nil }
            if let half = match[3]?.lowercased() {
                guard (1...12).contains(hour) else { return nil }
                hour = hour % 12 + (half == "p" ? 12 : 0)
            }
            return String(format: "%02d:%02d", hour, minute)
        }
        if let dateLine, let found = time(at: dateLine) { return found }
        let labelled = lines.indices.filter { lines[$0].lowercased().contains("time") }
        return (labelled + Array(lines.indices)).lazy.compactMap(time(at:)).first
    }

    // MARK: - Receipt number and payment

    private static let numberLabel = Pattern(
        "\\b(?:receipt|rcpt|invoice|inv|transaction|trans|txn|order)\\b ?(?:no\\b|number|num\\b|id\\b|ref\\b)?[ .:#]*"
            + "([A-Z0-9][A-Z0-9/-]{2,})"
    )

    private static func receiptNumber(_ lines: [String]) -> String? {
        for line in lines {
            for match in numberLabel.all(line) {
                guard let token = match[1], token.contains(where: \.isNumber),
                      !numeric.matches(token), !yearFirst.matches(token), !dayMonthName.matches(token),
                      AmountScanner.amounts(in: token).isEmpty else { continue }
                // "ORDER 3 x" and the like are not numbers of a receipt.
                if line[match.range.upperBound...].hasPrefix(".") { continue }
                return token
            }
        }
        return nil
    }

    private static let paymentMethods: [(String, Pattern)] = [
        ("Apple Pay", Pattern("\\bapple ?pay\\b")),
        ("Google Pay", Pattern("\\bgoogle ?pay\\b")),
        ("Visa Debit", Pattern("\\bvisa debit\\b")),
        ("Visa Credit", Pattern("\\bvisa credit\\b")),
        ("Visa", Pattern("\\bvisa\\b")),
        ("Mastercard", Pattern("\\bmaster ?card\\b")),
        ("American Express", Pattern("\\b(?:amex|american express)\\b")),
        ("Maestro", Pattern("\\bmaestro\\b")),
        ("PayPal", Pattern("\\bpaypal\\b")),
        ("Bank Transfer", Pattern("\\bbank transfer\\b")),
        ("Cheque", Pattern("\\bcheque\\b")),
        ("Debit Card", Pattern("\\bdebit\\b")),
        ("Credit Card", Pattern("\\bcredit card\\b")),
        ("Cash", Pattern("^cash\\b(?! ?(?:and|&|back|ier))|\\bpaid (?:by |in )?cash\\b|\\bcash tendered\\b")),
        ("Card", Pattern("^card\\b|\\bcard payment\\b|\\bpaid by card\\b|\\bcontactless\\b"))
    ]

    private static func paymentMethod(_ lines: [String]) -> String? {
        // "We accept Visa" says nothing about how this one was paid.
        let relevant = lines.filter { !$0.lowercased().contains("accept") }
        return paymentMethods.first { _, pattern in relevant.contains(where: pattern.matches) }?.0
    }

    // MARK: - Line items

    private static let money = "(?:£|€|\\$)? ?(\(AmountScanner.number))"
    private static let end = " ?(?:[A-Z]\\b|\\*)?$"
    private static let quantityPriceTotal = Pattern(
        "^(.*?) ?(?<![\\d.,])(\\d{1,4}(?:\\.\\d{1,3})?) ?(?:kg|g|l|ltr)? ?(?:x|×|@) ?\(money)(?: ?(?:each|ea|/ ?kg|/ ?l))? \(money)\(end)"
    )
    private static let quantityFirst = Pattern("^(\\d{1,3}) ?(?:x|×) (.+?) \(money)\(end)")
    private static let columns = Pattern("^(.+?) (\\d{1,3}) \(money) \(money)\(end)")
    private static let quantityOnly = Pattern(
        "^(\\d{1,4}(?:\\.\\d{1,3})?) ?(?:kg|g|l|ltr)? ?(?:x|×|@) ?\(money)(?: ?(?:each|ea|/ ?kg|/ ?l))?$"
    )
    private static let afterAmount = Pattern("^ ?(?:[A-Z]\\b|\\*)?$", caseSensitive: true)
    private static let notAProduct = Pattern(
        "\\b(?:change|tendered|balance|discount|savings?|saved|multibuy|points|clubcard|nectar|rounding|auth"
            + "|receipt|invoice|tel|phone|date|time|items?|qty|price|amount|due|refund|deposit paid)\\b"
            + "|www\\.|\\.co\\.uk|\\.com\\b|(?:vat|tax) ?(?:no|reg|number)"
    )

    private static func productName(_ text: String) -> String? {
        var name = text
        // A leading product code is not part of the name.
        if let code = Pattern("^\\d{5,} ").first(name) {
            name.removeSubrange(code.range)
        }
        name = name.trimmingCharacters(in: CharacterSet(charactersIn: " -:*.£€$@|"))
        return name.filter(\.isLetter).count >= 2 ? name : nil
    }

    private static func close(_ a: Decimal, _ b: Decimal) -> Bool {
        abs(a - b) <= Decimal(string: "0.02", locale: Money.posix)!
    }

    private static func lineItems(_ lines: [String], _ kinds: [LineKind], merchant: String?) -> [LineItemValues] {
        // Products are listed before the first line that adds them up.
        let firstSum = lines.indices.first { index in
            (kinds[index].isSubtotal || kinds[index].isTotal) && labelledAmount(lines, at: index) != nil
        } ?? lines.count

        var items: [LineItemValues] = []
        /// A line with words but no price: the name of a price on the next line.
        var pendingName: String?

        for index in 0..<firstSum {
            let line = lines[index]
            let kind = kinds[index]
            let isSum = kind.isSubtotal || kind.isTotal || kind.isVAT || kind.isPayment
            let isDate = numeric.matches(line) || dayMonthName.matches(line) || yearFirst.matches(line)
            let isAddress = address.matches(line) && AmountScanner.amounts(in: line).isEmpty
            if isSum || isDate || isAddress || notAProduct.matches(line) || line == merchant {
                pendingName = nil
                continue
            }

            // "2 @ 3.50" has no total of its own. It describes the line above when
            // the figures agree; otherwise it is not a product line.
            if let match = quantityOnly.first(line), let quantity = AmountScanner.decimal(match[1]!),
               let unit = AmountScanner.decimal(match[2]!) {
                if let last = items.indices.last, pendingName == nil, close(quantity * unit, items[last].totalPrice) {
                    items[last].quantity = quantity
                    items[last].unitPrice = unit
                }
                continue
            }

            let amounts = AmountScanner.amounts(in: line)
            guard let total = amounts.last else {
                pendingName = productName(line)
                continue
            }
            // A product's price ends its line, and discounts are not products.
            guard total.value > 0, afterAmount.matches(String(line[total.range.upperBound...])) else {
                pendingName = nil
                continue
            }

            var item: LineItemValues?
            if let match = quantityPriceTotal.first(line),
               let quantity = AmountScanner.decimal(match[2]!), let unit = AmountScanner.decimal(match[3]!) {
                if let name = productName(match[1] ?? "") ?? pendingName {
                    item = LineItemValues(
                        name: name, quantity: quantity,
                        unitPrice: close(quantity * unit, total.value) ? unit : nil, totalPrice: total.value
                    )
                }
            } else if let match = quantityFirst.first(line), let quantity = AmountScanner.decimal(match[1]!) {
                var text = match[2]!
                var unit: Decimal?
                // "2 x NAME 3.50 7.00" prints the price of one as well.
                if let printed = AmountScanner.amounts(in: text).last,
                   afterAmount.matches(String(text[printed.range.upperBound...])) {
                    unit = close(quantity * printed.value, total.value) ? printed.value : nil
                    text = String(text[..<printed.range.lowerBound])
                }
                if let name = productName(text) {
                    item = LineItemValues(name: name, quantity: quantity, unitPrice: unit, totalPrice: total.value)
                }
            } else if let match = columns.first(line), let quantity = AmountScanner.decimal(match[2]!),
                      let unit = AmountScanner.decimal(match[3]!), close(quantity * unit, total.value),
                      let name = productName(match[1]!) {
                item = LineItemValues(name: name, quantity: quantity, unitPrice: unit, totalPrice: total.value)
            } else if let first = amounts.first {
                var unit: Decimal?
                if amounts.count == 2, first.value == total.value { unit = first.value }
                if let name = productName(String(line[..<first.range.lowerBound])) ?? pendingName {
                    item = LineItemValues(name: name, unitPrice: unit, totalPrice: total.value)
                }
            }
            if let item { items.append(item) }
            pendingName = nil
        }
        return items
    }

    // MARK: - Amounts

    private static func subtotal(_ lines: [String], _ kinds: [LineKind]) -> Decimal? {
        lines.indices.last { kinds[$0].isSubtotal && labelledAmount(lines, at: $0) != nil }
            .flatMap { labelledAmount(lines, at: $0)?.value }
    }

    /// One printed figure only. Several VAT rates are not added up.
    private static func vatAmount(_ lines: [String], _ kinds: [LineKind]) -> Decimal? {
        var found: [(isTotal: Bool, value: Decimal)] = []
        for index in lines.indices {
            let amounts = AmountScanner.amounts(in: lines[index])
            // A summary row, net VAT gross, under headings that say so.
            let isRow = amounts.count == 3 && amounts[0].value + amounts[1].value == amounts[2].value
                && lines[max(0, index - 3)...index].contains {
                    let heading = $0.lowercased()
                    return heading.contains("vat") && heading.contains("net")
                }
            var value: Decimal?
            if isRow {
                value = amounts[1].value
            } else if kinds[index].isVAT {
                value = amounts.last?.value ?? labelledAmount(lines, at: index)?.value
            }
            if let value { found.append((lines[index].lowercased().contains("total"), value)) }
        }
        if let total = found.last(where: { $0.isTotal }) { return total.value }
        let values = Set(found.map { $0.value })
        return values.count == 1 ? values.first : nil
    }

    /// The total is a figure the receipt labels as one. Other figures can confirm
    /// it; a number is never taken just for being last or largest.
    private static func total(_ lines: [String], _ kinds: [LineKind], values: TransactionValues) -> Decimal? {
        var candidates: [(value: Decimal, isStrong: Bool)] = []
        var payments: [Decimal] = []
        var change: Decimal = 0
        for index in lines.indices {
            if kinds[index].isTotal {
                if let amount = labelledAmount(lines, at: index) {
                    candidates.append((amount.value, kinds[index].isStrongTotal))
                }
            } else if kinds[index].isPayment, let amount = AmountScanner.amounts(in: lines[index]).last {
                if lines[index].lowercased().hasPrefix("change") {
                    change = abs(amount.value)
                } else {
                    payments.append(amount.value)
                }
            }
        }

        let itemSum: Decimal? = values.lineItems.isEmpty
            ? nil : values.lineItems.reduce(Decimal(0)) { $0 + $1.totalPrice }
        let netPlusVAT = values.subtotal.flatMap { net in values.vatAmount.map { net + $0 } }
        let paid = payments + payments.map { $0 - change }

        func isConfirmed(_ value: Decimal) -> Bool {
            [itemSum, netPlusVAT].contains { $0.map { close($0, value) } ?? false }
                || paid.contains { close($0, value) }
        }

        // "Balance due 0.00" after payment is not what was bought.
        if candidates.contains(where: { $0.value != 0 }) {
            candidates.removeAll { $0.value == 0 }
        }
        if !candidates.isEmpty {
            // A "total to pay" outranks a plain total, which can be the figure
            // before a discount. Between equals, the confirmed one wins.
            let ranked = candidates.map {
                (value: $0.value, rank: ($0.isStrong ? 2 : 0) + (isConfirmed($0.value) ? 1 : 0))
            }
            let best = ranked.map { $0.rank }.max()
            return ranked.last { $0.rank == best }?.value
        }

        // No label at all: take a printed figure only when two independent
        // things agree on it.
        let printed = lines.indices.flatMap { index -> [Decimal] in
            kinds[index].isSubtotal || kinds[index].isVAT ? [] : AmountScanner.amounts(in: lines[index]).map(\.value)
        }
        if let sum = netPlusVAT, printed.contains(where: { close($0, sum) }) {
            return printed.last { close($0, sum) }
        }
        if let itemSum, let match = paid.last(where: { close($0, itemSum) }) {
            return match
        }
        return nil
    }
}
