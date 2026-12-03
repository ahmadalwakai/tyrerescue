import Foundation
import LocalAuthentication
import Observation

enum AuthAvailability: Equatable {
    case available
    /// No passcode is set, so there is nothing to unlock with.
    case noPasscode
    case unavailable
}

enum AuthOutcome: Equatable {
    case success
    case cancelled
    case failed
}

protocol Authenticating {
    var methodName: String { get }
    func availability() -> AuthAvailability
    func authenticate(reason: String) async -> AuthOutcome
}

/// Face ID or Touch ID, with the device passcode as the fallback.
struct DeviceAuthenticator: Authenticating {
    var methodName: String {
        let context = LAContext()
        _ = context.canEvaluatePolicy(.deviceOwnerAuthentication, error: nil)
        switch context.biometryType {
        case .faceID: return "Face ID"
        case .touchID: return "Touch ID"
        case .opticID: return "Optic ID"
        default: return "Passcode"
        }
    }

    func availability() -> AuthAvailability {
        var error: NSError?
        if LAContext().canEvaluatePolicy(.deviceOwnerAuthentication, error: &error) {
            return .available
        }
        return error?.code == LAError.Code.passcodeNotSet.rawValue ? .noPasscode : .unavailable
    }

    func authenticate(reason: String) async -> AuthOutcome {
        do {
            let passed = try await LAContext().evaluatePolicy(.deviceOwnerAuthentication, localizedReason: reason)
            return passed ? .success : .failed
        } catch let error as LAError where [.userCancel, .systemCancel, .appCancel].contains(error.code) {
            return .cancelled
        } catch {
            return .failed
        }
    }
}

/// The optional lock. Off until the user turns it on.
@MainActor
@Observable
final class AppLock {
    private static let key = "appLockEnabled"

    private(set) var isEnabled: Bool
    private(set) var isLocked: Bool
    /// True while the app is not in the foreground, to hide it in the app switcher.
    private(set) var isObscured = false
    private(set) var message: String?

    /// The system prompt is opened automatically once per lock. Cancelling it
    /// must not open it again.
    private var shouldPrompt: Bool
    private var isAuthenticating = false

    private let defaults: UserDefaults
    private let authenticator: Authenticating

    init(defaults: UserDefaults = .standard, authenticator: Authenticating = DeviceAuthenticator()) {
        self.defaults = defaults
        self.authenticator = authenticator
        let enabled = defaults.bool(forKey: Self.key)
        isEnabled = enabled
        isLocked = enabled
        shouldPrompt = enabled
    }

    var methodName: String { authenticator.methodName }

    var isCoverVisible: Bool { isEnabled && (isLocked || isObscured) }

    /// Turning the lock on or off both require proof that it is the owner.
    func setEnabled(_ enabled: Bool) async {
        guard enabled != isEnabled, !isAuthenticating else { return }
        message = nil
        guard authenticator.availability() == .available else {
            message = "Set a device passcode in iOS Settings first."
            return
        }
        isAuthenticating = true
        let outcome = await authenticator.authenticate(
            reason: enabled ? "Turn on the SlipVault lock" : "Turn off the SlipVault lock"
        )
        isAuthenticating = false
        guard outcome == .success else {
            if outcome == .failed { message = "Authentication failed." }
            return
        }
        isEnabled = enabled
        isLocked = false
        shouldPrompt = false
        defaults.set(enabled, forKey: Self.key)
    }

    func unlockIfNeeded() async {
        guard isLocked, shouldPrompt, !isObscured else { return }
        shouldPrompt = false
        await unlock()
    }

    func unlock() async {
        guard isLocked, !isAuthenticating else { return }
        // Without a passcode the owner could never get back to their receipts.
        // Removing a passcode already requires knowing it.
        if authenticator.availability() == .noPasscode {
            isEnabled = false
            isLocked = false
            defaults.set(false, forKey: Self.key)
            message = "The lock was turned off because this device no longer has a passcode."
            return
        }
        isAuthenticating = true
        let outcome = await authenticator.authenticate(reason: "Unlock your receipts")
        isAuthenticating = false
        if outcome == .success {
            isLocked = false
        }
    }

    func becameInactive() {
        // The Face ID sheet itself makes the app inactive.
        if !isAuthenticating { isObscured = true }
    }

    func becameActive() {
        isObscured = false
    }

    func enteredBackground() {
        isObscured = true
        guard isEnabled else { return }
        isLocked = true
        shouldPrompt = true
    }
}
