import Foundation

enum AccountError: LocalizedError, Equatable {
    case offline
    /// The server no longer accepts the session token.
    case sessionRejected
    case rateLimited
    case server(String)
    case unexpected

    var errorDescription: String? {
        switch self {
        case .offline: "Couldn't reach Tyre Rescue. Check your connection and try again."
        case .sessionRejected: "Your session ended. Sign in again."
        case .rateLimited: "Too many attempts. Please wait a few minutes and try again."
        case .server(let message): message
        case .unexpected: "Something went wrong. Please try again later."
        }
    }
}

protocol AccountServicing: Sendable {
    func register(name: String, email: String, password: String) async throws -> AccountSession
    func signIn(email: String, password: String) async throws -> AccountSession
    /// The server answers the same way whether or not the account exists.
    func requestPasswordReset(email: String) async throws
    func resendVerification(token: String) async throws
    func profile(token: String) async throws -> Account
    func deleteAccount(token: String, password: String) async throws
}

/// Tyre Rescue's customer account API, the one its own app signs in with. Only
/// account details are sent: receipts never leave the device.
struct TyreRescueAccountService: AccountServicing {
    static let production = URL(string: "https://www.tyrerescue.uk")!

    var baseURL = Self.production
    var urlSession = Self.makeSession()

    static func makeSession() -> URLSession {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.timeoutIntervalForRequest = 20
        configuration.httpShouldSetCookies = false
        return URLSession(configuration: configuration)
    }

    private struct ProfileResponse: Decodable {
        let profile: Account
    }

    private struct SuccessResponse: Decodable {
        let success: Bool
    }

    private struct ErrorResponse: Decodable {
        let error: String
    }

    func register(name: String, email: String, password: String) async throws -> AccountSession {
        try await decode(AccountSession.self, from: send(
            "POST", "auth/register", body: ["name": name, "email": email, "password": password]
        ))
    }

    func signIn(email: String, password: String) async throws -> AccountSession {
        try await decode(AccountSession.self, from: send(
            "POST", "auth/login", body: ["email": email, "password": password]
        ))
    }

    func requestPasswordReset(email: String) async throws {
        _ = try await decode(SuccessResponse.self, from: send(
            "POST", "auth/forgot-password", body: ["email": email]
        ))
    }

    func resendVerification(token: String) async throws {
        _ = try await decode(SuccessResponse.self, from: send(
            "POST", "auth/resend-verification", token: token, body: [:]
        ))
    }

    func profile(token: String) async throws -> Account {
        try await decode(ProfileResponse.self, from: send("GET", "me", token: token)).profile
    }

    func deleteAccount(token: String, password: String) async throws {
        _ = try await decode(SuccessResponse.self, from: send(
            "DELETE", "account", token: token, body: ["password": password, "confirmation": "DELETE"]
        ))
    }

    private func send(
        _ method: String, _ path: String, token: String? = nil, body: [String: String]? = nil
    ) async throws -> Data {
        var request = URLRequest(url: baseURL.appendingPathComponent("api/mobile/customer/\(path)"))
        request.httpMethod = method
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        if let token {
            request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        }
        if let body {
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
            request.httpBody = try JSONEncoder().encode(body)
        }

        let data: Data
        let response: URLResponse
        do {
            (data, response) = try await urlSession.data(for: request)
        } catch {
            throw AccountError.offline
        }

        let status = (response as? HTTPURLResponse)?.statusCode ?? 0
        if (200..<300).contains(status) { return data }
        // Without a token, a 401 is a wrong password and carries its own message.
        if status == 401, token != nil { throw AccountError.sessionRejected }
        if status == 429 { throw AccountError.rateLimited }
        if let failure = try? JSONDecoder().decode(ErrorResponse.self, from: data) {
            throw AccountError.server(failure.error)
        }
        throw AccountError.unexpected
    }

    private func decode<Value: Decodable>(_ type: Value.Type, from data: Data) throws -> Value {
        do {
            return try JSONDecoder().decode(type, from: data)
        } catch {
            throw AccountError.unexpected
        }
    }
}
