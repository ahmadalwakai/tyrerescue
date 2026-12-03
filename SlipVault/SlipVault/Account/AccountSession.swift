import Foundation
import Security

struct Account: Codable, Equatable {
    var id: String
    var name: String
    var email: String
    var emailVerified: Bool
}

struct AccountSession: Codable, Equatable {
    var token: String
    var account: Account

    /// The server calls the account `profile`.
    private enum CodingKeys: String, CodingKey {
        case token
        case account = "profile"
    }

    /// The `exp` claim of the server's token. The app only reads it to tell a
    /// token that ran out from one that was revoked. The server alone decides
    /// what a token may do.
    var tokenExpiry: Date? {
        let parts = token.split(separator: ".")
        guard parts.count == 3 else { return nil }
        var payload = parts[1]
            .replacingOccurrences(of: "-", with: "+")
            .replacingOccurrences(of: "_", with: "/")
        payload += String(repeating: "=", count: (4 - payload.count % 4) % 4)
        guard let data = Data(base64Encoded: payload),
              let claims = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let expiry = claims["exp"] as? Double else { return nil }
        return Date(timeIntervalSince1970: expiry)
    }

    func hasExpired(at date: Date) -> Bool {
        guard let tokenExpiry else { return false }
        return tokenExpiry <= date
    }
}

protocol SessionStoring {
    func load() -> AccountSession?
    func save(_ session: AccountSession)
    func clear()
}

/// Keeps the session in the Keychain of this device only. The password is never
/// stored.
struct KeychainSessionStore: SessionStoring {
    var service = "uk.tyrerescue.slipvault.session"

    private var query: [String: Any] {
        [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: "session"
        ]
    }

    func load() -> AccountSession? {
        var request = query
        request[kSecReturnData as String] = true
        request[kSecMatchLimit as String] = kSecMatchLimitOne
        var result: CFTypeRef?
        guard SecItemCopyMatching(request as CFDictionary, &result) == errSecSuccess,
              let data = result as? Data else { return nil }
        return try? JSONDecoder().decode(AccountSession.self, from: data)
    }

    func save(_ session: AccountSession) {
        guard let data = try? JSONEncoder().encode(session) else { return }
        clear()
        var item = query
        item[kSecValueData as String] = data
        item[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
        SecItemAdd(item as CFDictionary, nil)
    }

    func clear() {
        SecItemDelete(query as CFDictionary)
    }
}

/// The rules the server applies, checked here first so the message is immediate.
enum PasswordRules {
    static let summary = "8 to 72 characters, with an upper-case letter, a lower-case letter and a number."

    static func isAcceptable(_ password: String) -> Bool {
        password.count >= 8
            && password.utf8.count <= 72
            && ["[A-Z]", "[a-z]", "[0-9]"].allSatisfy {
                password.range(of: $0, options: .regularExpression) != nil
            }
    }
}
