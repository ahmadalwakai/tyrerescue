import SwiftUI
import UIKit

/// Covers the app in a window of its own, above any sheet or full-screen view,
/// so locking never closes what the user was doing.
@MainActor
final class PrivacyWindowPresenter {
    private var windows: [UIWindow] = []

    func hide() {
        windows.forEach { $0.isHidden = true }
        windows = []
    }

    func update(lock: AppLock) {
        guard lock.isCoverVisible else {
            hide()
            return
        }
        // The keyboard sits above other windows and could show typed text.
        UIApplication.shared.sendAction(#selector(UIResponder.resignFirstResponder), to: nil, from: nil, for: nil)
        // A window opened while locked needs a cover of its own.
        for case let scene as UIWindowScene in UIApplication.shared.connectedScenes
        where !windows.contains(where: { $0.windowScene === scene }) {
            let window = UIWindow(windowScene: scene)
            window.windowLevel = .alert + 1
            window.rootViewController = UIHostingController(rootView: LockView(lock: lock))
            window.isHidden = false
            windows.append(window)
        }
    }
}

struct LockView: View {
    let lock: AppLock

    var body: some View {
        ZStack {
            Color(.systemBackground).ignoresSafeArea()
            VStack(spacing: 20) {
                Image(systemName: "lock.fill")
                    .font(.largeTitle)
                    .foregroundStyle(.tint)
                    .accessibilityHidden(true)
                Text("SlipVault")
                    .font(.title2.bold())
                if lock.isLocked {
                    Button("Unlock with \(lock.methodName)") {
                        Task { await lock.unlock() }
                    }
                    .buttonStyle(.borderedProminent)
                }
            }
            .padding()
        }
        .tint(Color("AccentColor"))
        .accessibilityAddTraits(.isModal)
    }
}
