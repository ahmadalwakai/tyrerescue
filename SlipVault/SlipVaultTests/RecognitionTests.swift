import XCTest
@testable import SlipVault

@MainActor
final class RecognitionTests: XCTestCase {
    private func fragment(_ text: String, x: CGFloat, y: CGFloat) -> TextFragment {
        TextFragment(text: text, box: CGRect(x: x, y: y, width: 0.2, height: 0.04))
    }

    func testLinesReadTopToBottomAndLeftToRight() {
        let text = TextLayout.text(from: [
            fragment("12.50", x: 0.7, y: 0.201),
            fragment("SHOP", x: 0.1, y: 0.9),
            fragment("TOTAL", x: 0.1, y: 0.2)
        ])
        XCTAssertEqual(text, "SHOP\nTOTAL 12.50")
    }

    func testRecognisesPrintedEnglishOnDevice() throws {
        let url = try Fixtures.temporaryFile(
            named: "receipt.jpg", data: Fixtures.imageData(lines: ["CORNER GARAGE", "TOTAL 12.50"])
        )
        let text = try TextRecognizer.recognize(pages: [OCRPage(kind: .image, url: url)])

        XCTAssertTrue(text.contains("GARAGE"), text)
        XCTAssertTrue(text.contains("12.50"), text)
    }

    func testReadsTheTextOfAPDF() throws {
        let url = try Fixtures.temporaryFile(named: "invoice.pdf", data: Fixtures.pdfData(text: "Invoice 42"))
        XCTAssertTrue(try TextRecognizer.recognize(pdfAt: url).contains("Invoice 42"))
    }

    func testRecognitionStoresTextAndKeepsTheUsersCorrection() async throws {
        let harness = try Harness()
        let receipt = try harness.library.save(Fixtures.draft()).receipt
        let coordinator = RecognitionCoordinator(library: harness.library) { _ in "T0TAL 5.00" }

        await coordinator.run(receipt.id)
        XCTAssertEqual(receipt.text, "T0TAL 5.00")
        XCTAssertEqual(receipt.recognitionState, .done)

        try harness.library.setEditedText("TOTAL 5.00", for: receipt)
        await coordinator.run(receipt.id)

        XCTAssertEqual(receipt.text, "TOTAL 5.00")
        XCTAssertEqual(receipt.recognizedText, "T0TAL 5.00")

        try harness.library.useRecognizedText(for: receipt)
        XCTAssertEqual(receipt.text, "T0TAL 5.00")
    }

    func testAFailedRunIsRecorded() async throws {
        struct Failure: Error {}
        let harness = try Harness()
        let receipt = try harness.library.save(Fixtures.draft()).receipt
        let coordinator = RecognitionCoordinator(library: harness.library) { _ in throw Failure() }

        await coordinator.run(receipt.id)

        XCTAssertEqual(receipt.recognitionState, .failed)
        XCTAssertTrue(coordinator.running.isEmpty)
    }

    func testInterruptedRunsResume() async throws {
        let harness = try Harness()
        let receipt = try harness.library.save(Fixtures.draft()).receipt
        XCTAssertEqual(receipt.recognitionState, .pending)
        let coordinator = RecognitionCoordinator(library: harness.library) { _ in "done" }

        await coordinator.resumePending()

        XCTAssertEqual(receipt.recognizedText, "done")
    }
}
