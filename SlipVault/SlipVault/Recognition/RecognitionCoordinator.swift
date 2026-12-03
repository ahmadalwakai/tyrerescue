import Foundation
import Observation

/// Runs text recognition off the main thread, one run per receipt.
@MainActor
@Observable
final class RecognitionCoordinator {
    private(set) var running: Set<UUID> = []

    private let library: ReceiptLibrary
    private let recognize: @Sendable ([OCRPage]) throws -> String

    init(
        library: ReceiptLibrary,
        recognize: @escaping @Sendable ([OCRPage]) throws -> String = { try TextRecognizer.recognize(pages: $0) }
    ) {
        self.library = library
        self.recognize = recognize
    }

    func start(_ id: UUID) {
        Task { await run(id) }
    }

    /// Writes only `recognizedText`, so the user's own corrections survive.
    func run(_ id: UUID) async {
        guard !running.contains(id), let receipt = try? library.receipt(id: id), !receipt.pages.isEmpty else { return }
        let pages = receipt.orderedPages.map {
            OCRPage(kind: $0.kind, url: library.files.url(for: id, file: $0.originalFile))
        }
        running.insert(id)
        defer { running.remove(id) }
        receipt.recognitionState = .pending
        try? library.commit()

        let recognize = self.recognize
        let result = await Task.detached(priority: .userInitiated) {
            Result<String, Error>(catching: { try recognize(pages) })
        }.value

        // The receipt may have been deleted while recognition ran.
        guard let current = try? library.receipt(id: id) else { return }
        switch result {
        case .success(let text):
            current.recognizedText = text
            current.recognitionState = .done
        case .failure:
            current.recognitionState = .failed
        }
        try? library.commit()
    }

    /// Picks up receipts whose recognition was interrupted by the app closing.
    func resumePending() async {
        let pending = ((try? library.allReceipts()) ?? [])
            .filter { $0.recognitionState == .pending }
            .map(\.id)
        for id in pending {
            await run(id)
        }
    }
}
