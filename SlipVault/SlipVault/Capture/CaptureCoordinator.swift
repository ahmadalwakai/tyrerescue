import Foundation
import Observation

/// Runs one scan or import at a time, saves it, opens it and starts text
/// recognition.
@MainActor
@Observable
final class CaptureCoordinator {
    private(set) var isWorking = false
    var alert: AppAlert?

    private let library: ReceiptLibrary
    private let recognition: RecognitionCoordinator
    private let router: AppRouter

    init(library: ReceiptLibrary, recognition: RecognitionCoordinator, router: AppRouter) {
        self.library = library
        self.recognition = recognition
        self.router = router
    }

    /// A second request while one is running does nothing. With `keepOnFailure`
    /// the work is held so a scan, which exists only in memory, can be retried.
    func run(keepOnFailure: Bool = false, _ makeDraft: @escaping @MainActor () async throws -> ReceiptDraft) async {
        guard !isWorking else { return }
        isWorking = true
        defer { isWorking = false }
        do {
            let draft = try await makeDraft()
            let result = try library.save(draft)
            let id = result.receipt.id
            router.open(id)
            switch result {
            case .created:
                router.pendingReviewID = id
                recognition.start(id)
            case .alreadySaved:
                alert = AppAlert(title: "Already Saved", message: "This file was imported before. Here it is.")
            }
        } catch {
            var failure = AppAlert(error, title: "Couldn't Save the Receipt")
            if keepOnFailure {
                failure.retry = { [weak self] in
                    Task { await self?.run(keepOnFailure: true, makeDraft) }
                }
            }
            alert = failure
        }
    }
}
