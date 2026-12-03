import XCTest
@testable import SlipVault

@MainActor
final class QueryTests: XCTestCase {
    private var calendar: Calendar {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = TimeZone(identifier: "Europe/London")!
        return calendar
    }

    private func date(_ year: Int, _ month: Int, _ day: Int) -> Date {
        calendar.date(from: DateComponents(year: year, month: month, day: day, hour: 12))!
    }

    private var harness: Harness!
    private var fuel: ReceiptCategory!
    private var receipts: [Receipt] = []

    private func makeReceipts() throws {
        harness = try Harness()
        fuel = try harness.library.addCategory(named: "Fuel")

        let petrol = Receipt(title: "Fill up", merchant: "Corner Garage", date: date(2026, 3, 10))
        let lunch = Receipt(merchant: "Café Rouge", date: date(2026, 2, 28))
        let old = Receipt(merchant: "Tool Shop", date: date(2025, 12, 31))
        for receipt in [petrol, lunch, old] {
            harness.container.mainContext.insert(receipt)
        }
        petrol.category = fuel
        lunch.isFavorite = true
        old.recognizedText = "TORQUE WRENCH 49.99"
        try harness.library.commit()
        receipts = [lunch, old, petrol]
    }

    private func merchants(_ query: ReceiptQuery) -> [String] {
        query.apply(to: receipts, calendar: calendar, now: date(2026, 3, 15)).map(\.merchant)
    }

    func testSortsByNewestAndOldest() throws {
        try makeReceipts()
        XCTAssertEqual(merchants(ReceiptQuery()), ["Corner Garage", "Café Rouge", "Tool Shop"])
        XCTAssertEqual(merchants(ReceiptQuery(sort: .oldest)), ["Tool Shop", "Café Rouge", "Corner Garage"])
    }

    func testSearchesMerchantsAndExtractedText() throws {
        try makeReceipts()
        XCTAssertEqual(merchants(ReceiptQuery(searchText: "cafe")), ["Café Rouge"])
        XCTAssertEqual(merchants(ReceiptQuery(searchText: "torque")), ["Tool Shop"])
        XCTAssertEqual(merchants(ReceiptQuery(searchText: "nothing here")), [])
    }

    func testSearchUsesTheCorrectedText() throws {
        try makeReceipts()
        let old = try XCTUnwrap(receipts.first { $0.merchant == "Tool Shop" })
        try harness.library.setEditedText("SPANNER SET", for: old)

        XCTAssertEqual(merchants(ReceiptQuery(searchText: "spanner")), ["Tool Shop"])
        XCTAssertEqual(merchants(ReceiptQuery(searchText: "torque")), [])
    }

    func testFiltersByCategoryAndFavourite() throws {
        try makeReceipts()
        XCTAssertEqual(merchants(ReceiptQuery(categoryID: fuel.id)), ["Corner Garage"])
        XCTAssertEqual(merchants(ReceiptQuery(favoritesOnly: true)), ["Café Rouge"])
    }

    func testFiltersByDate() throws {
        try makeReceipts()
        XCTAssertEqual(merchants(ReceiptQuery(dateFilter: .thisMonth)), ["Corner Garage"])
        XCTAssertEqual(merchants(ReceiptQuery(dateFilter: .lastMonth)), ["Café Rouge"])
        XCTAssertEqual(merchants(ReceiptQuery(dateFilter: .thisYear)), ["Corner Garage", "Café Rouge"])

        let range = ReceiptQuery(dateFilter: .custom, from: date(2025, 12, 31), to: date(2026, 2, 28))
        XCTAssertEqual(merchants(range), ["Café Rouge", "Tool Shop"])
    }
}
