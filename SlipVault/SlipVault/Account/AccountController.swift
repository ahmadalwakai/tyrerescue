import Foundation
import Observation

/// Who is signed in. A verified account stays signed in while offline and after
/// its token has run out: the receipts are on this device, not on the server.
@MainActor
@Observable
final class AccountController {
    enum Stage: Equatable {
        case signedOut
        case awaitingVerification
        case signedIn
    }

    private(set) var session: AccountSession?
    /// Why the user was signed out, when they did not ask to be.
    private(set) var notice: String?

    let libraries: LibraryRegistry
    private let service: AccountServicing
    private let store: SessionStoring
    private let now: () -> Date

    init(
        service: AccountServicing = TyreRescueAccountService(),
        store: SessionStoring = KeychainSessionStore(),
        libraries: LibraryRegistry = LibraryRegistry(),
        now: @escaping () -> Date = Date.init
    ) {
        self.service = service
        self.store = store
        self.libraries = libraries
        self.now = now
        session = store.load()
    }

    var account: Account? { session?.account }

    var stage: Stage {
        guard let account else { return .signedOut }
        return account.emailVerified ? .signedIn : .awaitingVerification
    }

    func register(name: String, email: String, password: String) async throws {
        adopt(try await service.register(
            name: name.trimmingCharacters(in: .whitespacesAndNewlines),
            email: Self.normalised(email),
            password: password
        ))
    }

    func signIn(email: String, password: String) async throws {
        adopt(try await service.signIn(email: Self.normalised(email), password: password))
    }

    func requestPasswordReset(email: String) async throws {
        try await service.requestPasswordReset(email: Self.normalised(email))
    }

    func resendVerification() async throws {
        guard let current = session else { return }
        do {
            try await service.resendVerification(token: current.token)
        } catch AccountError.sessionRejected {
            end(current)
            throw AccountError.sessionRejected
        }
    }

    /// Asks the server about the signed-in account: whether the email is now
    /// verified, and whether the session still stands.
    func refresh() async throws {
        guard let current = session else { return }
        do {
            let account = try await service.profile(token: current.token)
            guard session?.token == current.token else { return }
            adopt(AccountSession(token: current.token, account: account))
        } catch AccountError.sessionRejected {
            // A token rejected before its time was revoked, by a new password
            // or a suspended account. One that simply ran out signs nobody out.
            if current.account.emailVerified, current.hasExpired(at: now()) { return }
            end(current)
        }
    }

    func signOut() {
        store.clear()
        session = nil
        notice = nil
    }

    /// Deletes the account on the server. Signing in again first proves the
    /// password and gives a token that has not run out.
    func deleteAccount(password: String) async throws {
        guard let account else { return }
        let fresh = try await service.signIn(email: account.email, password: password)
        guard fresh.account.id == account.id else { throw AccountError.unexpected }
        try await service.deleteAccount(token: fresh.token, password: password)
        libraries.release(account.id)
        signOut()
    }

    private func adopt(_ new: AccountSession) {
        store.save(new)
        session = new
        notice = nil
    }

    private func end(_ rejected: AccountSession) {
        guard session?.token == rejected.token else { return }
        signOut()
        notice = AccountError.sessionRejected.errorDescription
    }

    private static func normalised(_ email: String) -> String {
        email.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    }
}

#if DEBUG
/// Stands in for the server when the build script takes screenshots, so that no
/// request is made and no account is needed.
struct PreviewAccountService: AccountServicing {
    static let account = Account(id: "preview", name: "Sam Taylor", email: "sam@example.com", emailVerified: true)

    func register(name: String, email: String, password: String) async throws -> AccountSession { throw AccountError.offline }
    func signIn(email: String, password: String) async throws -> AccountSession { throw AccountError.offline }
    func requestPasswordReset(email: String) async throws { throw AccountError.offline }
    func resendVerification(token: String) async throws { throw AccountError.offline }
    func profile(token: String) async throws -> Account { throw AccountError.offline }
    func deleteAccount(token: String, password: String) async throws { throw AccountError.offline }
}

struct PreviewSessionStore: SessionStoring {
    let session: AccountSession?

    func load() -> AccountSession? { session }
    func save(_ session: AccountSession) {}
    func clear() {}
}
#endif

extension AccountController {
    /// The controller the app runs with.
    static func forLaunch() -> AccountController {
        #if DEBUG
        // `-uiPreview signedIn|signedOut|register|forgot|verify`, for screenshots.
        if let preview = UserDefaults.standard.string(forKey: "uiPreview") {
            var account = PreviewAccountService.account
            account.emailVerified = preview == "signedIn"
            let session = ["signedIn", "verify"].contains(preview)
                ? AccountSession(token: "preview", account: account)
                : nil
            return AccountController(service: PreviewAccountService(), store: PreviewSessionStore(session: session))
        }
        #endif
        return AccountController()
    }
}
