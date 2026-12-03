import SwiftData
import SwiftUI

@main
struct SlipVaultApp: App {
    @State private var accounts = AccountController.forLaunch()
    @Environment(\.scenePhase) private var scenePhase

    var body: some Scene {
        WindowGroup {
            Group {
                switch accounts.stage {
                case .signedOut:
                    AuthFlowView()
                case .awaitingVerification:
                    VerifyEmailView()
                case .signedIn:
                    if let id = accounts.account?.id {
                        // A different account gets a fresh view of its own receipts.
                        LibraryHost(folder: accounts.libraries.folder(for: id))
                            .id(id)
                    }
                }
            }
            .environment(accounts)
            .environment(\.locale, AppLocale.english)
            // Also runs at launch. Coming back from the email app is when a new
            // account has usually just been confirmed.
            .task(id: scenePhase) {
                if scenePhase == .active { try? await accounts.refresh() }
            }
        }
    }
}

/// The signed-in app, over one account's receipts.
private struct LibraryHost: View {
    let folder: String
    @State private var launcher = AppLauncher()
    @Environment(\.scenePhase) private var scenePhase

    var body: some View {
        switch launcher.state {
        case .opening:
            ProgressView()
                .task { launcher.load(folder: folder) }
        case .ready(let services):
            RootView()
                .modelContainer(services.container)
                .environment(services)
                .environment(services.router)
                .environment(services.lock)
                .environment(services.recognition)
                .environment(services.capture)
                .task { await services.start() }
                .onAppear { services.privacy.update(lock: services.lock) }
                .onDisappear { services.privacy.hide() }
                .onChange(of: scenePhase) { _, phase in services.sceneChanged(to: phase) }
                .onChange(of: services.lock.isCoverVisible) { _, _ in
                    services.privacy.update(lock: services.lock)
                }
        case .failed(let message):
            StorageFailureView(message: message) { launcher.load(folder: folder) }
        }
    }
}
