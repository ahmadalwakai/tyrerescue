import SwiftData
import SwiftUI

@main
struct SlipVaultApp: App {
    @State private var launcher = AppLauncher()
    @Environment(\.scenePhase) private var scenePhase

    var body: some Scene {
        WindowGroup {
            Group {
                switch launcher.state {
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
                        .onChange(of: scenePhase) { _, phase in services.sceneChanged(to: phase) }
                        .onChange(of: services.lock.isCoverVisible) { _, _ in
                            services.privacy.update(lock: services.lock)
                        }
                case .failed(let message):
                    StorageFailureView(message: message) { launcher.load() }
                }
            }
            .environment(\.locale, AppLocale.english)
        }
    }
}
