import PDFKit
import XCTest
@testable import SlipVault

@MainActor
final class ExportTests: XCTestCase {
    func testImagesBecomeAPDFWithOnePageEach() throws {
        let harness = try Harness()
        let draft = try ReceiptImporter.draft(images: [Fixtures.imageData(), Fixtures.imageData(lines: ["TWO"])])
        let receipt = try harness.library.save(draft).receipt
        let job = ExportJob(receipt: receipt, files: harness.files, useOriginals: false)

        let url = try ReceiptExporter.pdf(for: job)

        XCTAssertEqual(PDFDocument(url: url)?.pageCount, 2)
        XCTAssertEqual(try ReceiptExporter.images(for: job).count, 2)
    }

    func testAnImportedPDFIsSharedUnchanged() throws {
        let harness = try Harness()
        let data = Fixtures.pdfData(pages: 3)
        let receipt = try harness.library.save(try ReceiptImporter.draft(pdf: data)).receipt

        let url = try ReceiptExporter.pdf(for: ExportJob(receipt: receipt, files: harness.files, useOriginals: false))

        XCTAssertEqual(try Data(contentsOf: url), data)
    }

    func testAMissingFileIsReported() {
        let missing = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        let job = ExportJob(name: "x", isPDF: false, files: [missing])
        XCTAssertThrowsError(try ReceiptExporter.pdf(for: job)) {
            XCTAssertEqual($0 as? ExportError, .missingFile)
        }
    }

    func testFileNamesAreSafe() {
        XCTAssertEqual(ReceiptExporter.safeFileName("A/B: C?"), "A B  C")
        XCTAssertEqual(ReceiptExporter.safeFileName("..."), "Receipt")
    }
}

private final class FakeAuthenticator: Authenticating {
    var methodName = "Face ID"
    var state = AuthAvailability.available
    var outcome = AuthOutcome.success
    private(set) var requests = 0

    func availability() -> AuthAvailability { state }

    func authenticate(reason: String) async -> AuthOutcome {
        requests += 1
        return outcome
    }
}

@MainActor
final class AppLockTests: XCTestCase {
    private func makeDefaults() -> UserDefaults {
        UserDefaults(suiteName: UUID().uuidString)!
    }

    func testTheLockIsOptionalAndOffAtFirst() {
        let lock = AppLock(defaults: makeDefaults(), authenticator: FakeAuthenticator())
        XCTAssertFalse(lock.isEnabled)
        XCTAssertFalse(lock.isLocked)
        lock.enteredBackground()
        XCTAssertFalse(lock.isCoverVisible)
    }

    func testTurningItOnNeedsAuthenticationAndPersists() async {
        let defaults = makeDefaults()
        let authenticator = FakeAuthenticator()
        authenticator.outcome = .failed
        let lock = AppLock(defaults: defaults, authenticator: authenticator)

        await lock.setEnabled(true)
        XCTAssertFalse(lock.isEnabled)

        authenticator.outcome = .success
        await lock.setEnabled(true)
        XCTAssertTrue(lock.isEnabled)
        XCTAssertTrue(AppLock(defaults: defaults, authenticator: authenticator).isLocked)
    }

    func testBackgroundLocksAndCancellingDoesNotPromptAgain() async {
        let authenticator = FakeAuthenticator()
        let lock = AppLock(defaults: makeDefaults(), authenticator: authenticator)
        await lock.setEnabled(true)

        lock.enteredBackground()
        XCTAssertTrue(lock.isLocked)
        lock.becameActive()
        authenticator.outcome = .cancelled
        await lock.unlockIfNeeded()
        await lock.unlockIfNeeded()

        XCTAssertTrue(lock.isLocked)
        XCTAssertEqual(authenticator.requests, 2) // once to turn on, once to unlock

        authenticator.outcome = .success
        await lock.unlock()
        XCTAssertFalse(lock.isLocked)
    }

    func testAPasscodeIsRequiredToTurnItOn() async {
        let authenticator = FakeAuthenticator()
        authenticator.state = .noPasscode
        let lock = AppLock(defaults: makeDefaults(), authenticator: authenticator)

        await lock.setEnabled(true)

        XCTAssertFalse(lock.isEnabled)
        XCTAssertNotNil(lock.message)
    }

    func testRemovingThePasscodeNeverLocksTheOwnerOut() async {
        let authenticator = FakeAuthenticator()
        let lock = AppLock(defaults: makeDefaults(), authenticator: authenticator)
        await lock.setEnabled(true)
        lock.enteredBackground()

        authenticator.state = .noPasscode
        await lock.unlock()

        XCTAssertFalse(lock.isLocked)
        XCTAssertFalse(lock.isEnabled)
    }
}
