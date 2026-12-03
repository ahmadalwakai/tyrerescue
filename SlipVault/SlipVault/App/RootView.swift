import SwiftUI

struct RootView: View {
    @Environment(AppRouter.self) private var router
    @Environment(CaptureCoordinator.self) private var capture

    var body: some View {
        @Bindable var router = router
        @Bindable var capture = capture
        TabView(selection: $router.tab) {
            HomeView()
                .tabItem { Label("Home", systemImage: "house") }
                .tag(AppTab.home)
            TransactionsView()
                .tabItem { Label("Transactions", systemImage: "list.bullet.rectangle") }
                .tag(AppTab.transactions)
            ScanView()
                .tabItem { Label("Scan", systemImage: "doc.viewfinder") }
                .tag(AppTab.scan)
            SettingsView()
                .tabItem { Label("Settings", systemImage: "gearshape") }
                .tag(AppTab.settings)
        }
        .overlay {
            if capture.isWorking {
                ProgressView("Saving receipt…")
                    .padding(24)
                    .background(.regularMaterial, in: RoundedRectangle(cornerRadius: 16))
            }
        }
        .appAlert($capture.alert)
    }
}

struct StorageFailureView: View {
    let message: String
    let retry: () -> Void

    var body: some View {
        ContentUnavailableView {
            Label("Couldn't Open Your Receipts", systemImage: "exclamationmark.triangle")
        } description: {
            Text("Nothing has been deleted. Free some storage space or restart your device, then try again.\n\n\(message)")
        } actions: {
            Button("Try Again", action: retry)
                .buttonStyle(.borderedProminent)
        }
    }
}
