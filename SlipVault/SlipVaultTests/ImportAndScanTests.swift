import UIKit
import XCTest
@testable import SlipVault

/// The document camera does not run in the simulator, so scanning is tested from
/// the pages it would return.
final class ImportAndScanTests: XCTestCase {
    func testScannedPagesKeepTheOriginalAndAddAnEnhancedCopy() throws {
        let image = try XCTUnwrap(UIImage(data: Fixtures.imageData()))
        let draft = try ReceiptImporter.draft(scannedPages: [image, image, image])

        XCTAssertEqual(draft.pages.count, 3)
        XCTAssertTrue(draft.pages.allSatisfy { !$0.originalData.isEmpty && $0.enhancedData != nil })
    }

    func testImportedPhotosAreStoredByteForByte() throws {
        let data = Fixtures.imageData()
        let draft = try ReceiptImporter.draft(images: [data])

        XCTAssertEqual(draft.pages.first?.originalData, data)
        XCTAssertEqual(draft.pages.first?.originalExtension, "jpeg")
        XCTAssertNotNil(draft.pages.first?.enhancedData)
        XCTAssertEqual(draft.contentHash, try ReceiptImporter.draft(images: [data]).contentHash)
    }

    func testImportingAPDF() throws {
        let url = try Fixtures.temporaryFile(named: "invoice.pdf", data: Fixtures.pdfData(pages: 2))
        let draft = try ReceiptImporter.draft(fileAt: url)

        XCTAssertEqual(draft.pages.map(\.kind), [.pdf])
    }

    func testTheContentDecidesTheTypeNotTheName() throws {
        let url = try Fixtures.temporaryFile(named: "photo.dat", data: Fixtures.imageData())
        XCTAssertEqual(try ReceiptImporter.draft(fileAt: url).pages.map(\.kind), [.image])
    }

    func testUnsupportedFile() throws {
        let url = try Fixtures.temporaryFile(named: "notes.txt", data: Data("hello".utf8))
        XCTAssertThrowsError(try ReceiptImporter.draft(fileAt: url)) {
            XCTAssertEqual($0 as? ImportError, .unsupportedFormat)
        }
    }

    func testDamagedPDF() throws {
        let url = try Fixtures.temporaryFile(named: "broken.pdf", data: Data("%PDF-1.4 nonsense".utf8))
        XCTAssertThrowsError(try ReceiptImporter.draft(fileAt: url)) {
            let error = $0 as? ImportError
            XCTAssertTrue(error == .unreadablePDF || error == .emptyPDF, "\($0)")
        }
    }

    func testPasswordProtectedPDF() {
        XCTAssertThrowsError(try ReceiptImporter.draft(pdf: Fixtures.pdfData(password: "secret"))) {
            XCTAssertEqual($0 as? ImportError, .passwordProtectedPDF)
        }
    }

    func testDamagedImage() {
        XCTAssertThrowsError(try ReceiptImporter.draft(images: [Data([0xFF, 0xD8, 0x00])])) {
            XCTAssertEqual($0 as? ImportError, .unsupportedFormat)
        }
    }

    func testMissingFile() {
        let url = FileManager.default.temporaryDirectory.appendingPathComponent("\(UUID().uuidString).pdf")
        XCTAssertThrowsError(try ReceiptImporter.draft(fileAt: url)) {
            XCTAssertEqual($0 as? ImportError, .cannotReadFile)
        }
    }
}
