import Foundation
import Observation
import SwiftData
import SwiftUI

/// The app speaks English whatever the device language is, dates included.
enum AppLocale {
    static let english = Locale(identifier: "en_GB")
}

/// Opens the local store. A failure is shown to the user; nothing is deleted or
/// replaced, so the receipts are still there when the problem is fixed.
@MainActor
@Observable
final class AppLauncher {
    enum State {
        case ready(AppServices)
        case failed(String)
    }

    private(set) var state: State = .failed("")

    init() {
        load()
    }

    func load() {
        do {
            state = .ready(try AppServices(locations: StorageLocations.standard()))
        } catch {
            state = .failed(error.localizedDescription)
        }
    }
}

@MainActor
@Observable
final class AppServices {
    let container: ModelContainer
    let files: ReceiptFileStore
    let library: ReceiptLibrary
    let recognition: RecognitionCoordinator
    let capture: CaptureCoordinator
    let router: AppRouter
    let lock: AppLock
    let privacy = PrivacyWindowPresenter()

    private var hasStarted = false

    init(locations: StorageLocations) throws {
        try locations.prepare()
        container = try PersistenceController.makeContainer(storeURL: locations.storeURL)
        files = ReceiptFileStore(locations: locations)
        library = ReceiptLibrary(context: container.mainContext, files: files)
        recognition = RecognitionCoordinator(library: library)
        router = AppRouter()
        capture = CaptureCoordinator(library: library, recognition: recognition, router: router)
        lock = AppLock()
    }

    /// Runs once per launch: finishes interrupted work from the last one.
    func start() async {
        guard !hasStarted else { return }
        hasStarted = true
        library.recoverInterruptedChanges()
        ReceiptExporter.clearExports()
        try? library.seedDefaultCategories()
        await lock.unlockIfNeeded()
        await recognition.resumePending()
    }

    func sceneChanged(to phase: ScenePhase) {
        switch phase {
        case .active:
            lock.becameActive()
            Task { await lock.unlockIfNeeded() }
        case .inactive:
            lock.becameInactive()
        case .background:
            lock.enteredBackground()
        @unknown default:
            break
        }
    }
}
