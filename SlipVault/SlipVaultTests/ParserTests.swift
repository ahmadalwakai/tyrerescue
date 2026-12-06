import XCTest
@testable import SlipVault

final class ParserTests: XCTestCase {
    private var calendar: Calendar {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = TimeZone(identifier: "Europe/London")!
        return calendar
    }

    private var now: Date {
        calendar.date(from: DateComponents(year: 2026, month: 12, day: 3, hour: 12))!
    }

    private func parse(_ lines: String...) -> ParsedReceipt {
        ReceiptParser.parse(lines.joined(separator: "\n"), now: now, calendar: calendar)
    }

    private func money(_ text: String) -> Decimal {
        Decimal(string: text, locale: Money.posix)!
    }

    private func item(_ name: String, _ quantity: String, _ unit: String?, _ total: String) -> LineItemValues {
        LineItemValues(name: name, quantity: money(quantity), unitPrice: unit.map(money), totalPrice: money(total))
    }

    func testReadsAWholeReceipt() {
        let parsed = parse(
            "TRADE POINT",
            "Unit 4 Hillington Park",
            "Glasgow G52 4BL",
            "Tel 0141 000 0000",
            "Date: 31/07/2026 14:32",
            "Receipt No: TP-10482",
            "TORQUE WRENCH 42.50",
            "SOCKET SET 38.99",
            "2 x WORK LIGHT 12.00 24.00",
            "CABLE TIES 4.99",
            "SUBTOTAL 110.48",
            "VAT 20% 22.10",
            "TOTAL GBP 132.58",
            "VISA DEBIT 132.58"
        )
        let values = parsed.values

        XCTAssertEqual(values.merchantName, "TRADE POINT")
        XCTAssertEqual(values.day, "2026-07-31")
        XCTAssertEqual(values.time, "14:32")
        XCTAssertEqual(values.receiptNumber, "TP-10482")
        XCTAssertEqual(values.paymentMethod, "Visa Debit")
        XCTAssertEqual(values.currency, "GBP")
        XCTAssertEqual(values.subtotal, money("110.48"))
        XCTAssertEqual(values.vatAmount, money("22.10"))
        XCTAssertEqual(values.totalAmount, money("132.58"))
        XCTAssertEqual(values.lineItems, [
            item("TORQUE WRENCH", "1", nil, "42.50"),
            item("SOCKET SET", "1", nil, "38.99"),
            item("WORK LIGHT", "2", "12.00", "24.00"),
            item("CABLE TIES", "1", nil, "4.99")
        ])
        XCTAssertEqual(values.itemCount, 5)
        XCTAssertEqual(parsed.categoryName, "Tools & Equipment")
    }

    func testNothingIsInventedWhenTheReceiptDoesNotSay() {
        let parsed = parse("Mystery Shop", "Thank you")

        XCTAssertEqual(parsed.values, TransactionValues(merchantName: "Mystery Shop"))
        XCTAssertNil(parsed.categoryName)
        XCTAssertEqual(parse("").values, TransactionValues())
    }

    func testTheLastNumberIsNotTakenAsTheTotal() {
        let values = parse(
            "CORNER STORE",
            "Milk 1.20",
            "Bread 1.50",
            "Loyalty points balance 450.00"
        ).values

        XCTAssertNil(values.totalAmount)
        XCTAssertEqual(values.lineItems.map(\.name), ["Milk", "Bread"])
    }

    func testCashAndChangeAreNotTheTotal() {
        let parsed = parse(
            "CITY CAFE",
            "Coffee 3.00",
            "Sandwich 5.00",
            "TOTAL 8.00",
            "CASH 10.00",
            "CHANGE 2.00"
        )

        XCTAssertEqual(parsed.values.totalAmount, money("8.00"))
        XCTAssertEqual(parsed.values.paymentMethod, "Cash")
        XCTAssertEqual(parsed.values.lineItems.count, 2)
        XCTAssertEqual(parsed.categoryName, "Meals")
        // No symbol or code is printed, so no currency is assumed.
        XCTAssertNil(parsed.values.currency)
    }

    func testTotalToPayOutranksTheFigureBeforeADiscount() {
        let values = parse(
            "HARDWARE BARN",
            "WIDGET 30.00",
            "TOTAL 30.00",
            "DISCOUNT -5.00",
            "TOTAL TO PAY 25.00"
        ).values

        XCTAssertEqual(values.totalAmount, money("25.00"))
        XCTAssertEqual(values.lineItems.count, 1)
    }

    func testAnUnlabelledTotalNeedsTwoThingsToAgree() {
        XCTAssertEqual(
            parse("SHOP ONE", "NET AMOUNT 10.00", "VAT 2.00", "12.00").values.totalAmount, money("12.00")
        )
        XCTAssertNil(parse("SHOP ONE", "12.00").values.totalAmount)
    }

    func testCurrencyMustBeExplicit() {
        XCTAssertEqual(parse("A SHOP", "TOTAL £4.00").values.currency, "GBP")
        XCTAssertEqual(parse("A SHOP", "TOTAL €12,50").values.currency, "EUR")
        XCTAssertEqual(parse("A SHOP", "TOTAL €12,50").values.totalAmount, money("12.50"))
        XCTAssertEqual(parse("A SHOP", "TOTAL 1,234.50 AED").values.currency, "AED")
        XCTAssertEqual(parse("A SHOP", "TOTAL 1,234.50 AED").values.totalAmount, money("1234.50"))
        // A dollar sign alone does not say which dollar.
        XCTAssertNil(parse("A SHOP", "TOTAL $12.00").values.currency)
        XCTAssertEqual(parse("A SHOP", "TOTAL $12.00").values.totalAmount, money("12.00"))
    }

    func testDates() {
        XCTAssertEqual(parse("A SHOP", "12 Sep 2026").values.day, "2026-09-12")
        XCTAssertEqual(parse("A SHOP", "Jul 31, 2026").values.day, "2026-07-31")
        XCTAssertEqual(parse("A SHOP", "2026-07-31").values.day, "2026-07-31")
        XCTAssertEqual(parse("A SHOP", "03/04/2026").values.day, "2026-04-03")
        XCTAssertEqual(parse("A SHOP", "07/31/2026").values.day, "2026-07-31")
        XCTAssertNil(parse("A SHOP", "31/02/2026").values.day)
        XCTAssertNil(parse("A SHOP", "EXPIRY 01/05/2026").values.day)
        // A receipt cannot be from the future.
        XCTAssertNil(parse("A SHOP", "01/05/2027").values.day)
    }

    /// Text from a PDF, or typed by the user, can carry the digits of other
    /// scripts. The date rules match them, so they are read by their value.
    func testDatesWrittenInOtherDigits() {
        XCTAssertEqual(parse("A SHOP", "Date: ٣١/٠٧/٢٦").values.day, "2026-07-31")
        XCTAssertEqual(parse("A SHOP", "٣١ Jul ٢٦").values.day, "2026-07-31")
        XCTAssertEqual(parse("A SHOP", "Jul ٣١, 2026").values.day, "2026-07-31")
        XCTAssertEqual(parse("A SHOP", "2026-۰۷-۳۱").values.day, "2026-07-31")
        XCTAssertEqual(parse("A SHOP", "٣١/٠٧/٢٦ ٢:30").values.time, "02:30")
        XCTAssertNil(parse("A SHOP", "٣١/٠٢/٢٦").values.day)
    }

    func testQuantityPrintedUnderItsItem() {
        let parsed = parse("MOTOR FACTORS LTD", "WIPER BLADES 14.00", "2 @ 7.00", "TOTAL 14.00")

        XCTAssertEqual(parsed.values.lineItems, [item("WIPER BLADES", "2", "7.00", "14.00")])
        XCTAssertEqual(parsed.values.itemCount, 2)
        XCTAssertEqual(parsed.categoryName, "Tyres & Parts")
    }

    func testPriceOnTheLineUnderTheName() {
        let values = parse("TOOL STORE", "ADJUSTABLE SPANNER", "12.50", "TOTAL 12.50").values

        XCTAssertEqual(values.lineItems, [item("ADJUSTABLE SPANNER", "1", nil, "12.50")])
        XCTAssertEqual(values.totalAmount, money("12.50"))
    }

    func testVATIncludedInTheTotal() {
        let values = parse("A SHOP", "TOTAL 12.00", "TOTAL INCLUDES VAT 2.00").values

        XCTAssertEqual(values.totalAmount, money("12.00"))
        XCTAssertEqual(values.vatAmount, money("2.00"))
    }

    func testCategoryIsLeftOpenWhenTheRulesCannotTell() {
        XCTAssertNil(CategoryRules.category(merchant: "Smith and Sons", items: ["Widget"]))
        XCTAssertNil(CategoryRules.category(merchant: nil, items: ["Coffee", "Diesel"]))
        XCTAssertEqual(CategoryRules.category(merchant: nil, items: ["Diesel"]), "Fuel")
    }

    func testEveryRuleNamesABuiltInCategory() {
        for rule in CategoryRules.rules {
            XCTAssertTrue(ReceiptCategory.defaultNames.contains(rule.category), rule.category)
        }
    }

    func testItemCount() {
        XCTAssertEqual(ItemCount.of([]), 0)
        XCTAssertEqual(ItemCount.of([1, 3]), 4)
        // A weighed line is one item.
        XCTAssertEqual(ItemCount.of([money("0.452"), 1]), 2)
        XCTAssertEqual(ItemCount.label(1), "1 item")
        XCTAssertEqual(ItemCount.label(5), "5 items")
    }

    /// From a picture of a receipt, through on-device recognition, to its values.
    func testReadsAReceiptImage() throws {
        let url = try Fixtures.temporaryFile(
            named: "receipt.jpg",
            data: Fixtures.imageData(lines: ["TRADE POINT", "31/07/2026", "SOCKET SET 38.99", "TOTAL GBP 38.99"])
        )
        let text = try TextRecognizer.recognize(pages: [OCRPage(kind: .image, url: url)])
        let values = ReceiptParser.parse(text, now: now, calendar: calendar).values

        XCTAssertEqual(values.merchantName, "TRADE POINT", text)
        XCTAssertEqual(values.day, "2026-07-31", text)
        XCTAssertEqual(values.currency, "GBP", text)
        XCTAssertEqual(values.totalAmount, money("38.99"), text)
        XCTAssertEqual(values.lineItems.count, 1, text)
    }
}
