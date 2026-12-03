import XCTest
@testable import SlipVault

/// Answers requests in place of the server. Nothing here touches the network.
private final class StubProtocol: URLProtocol {
    static var status = 200
    static var body = "{}"
    static var failure: URLError?
    static var requests: [(request: URLRequest, body: [String: String])] = []

    static func reset() {
        status = 200
        body = "{}"
        failure = nil
        requests = []
    }

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func stopLoading() {}

    override func startLoading() {
        var sent = Data()
        if let stream = request.httpBodyStream {
            stream.open()
            var buffer = [UInt8](repeating: 0, count: 1024)
            while stream.hasBytesAvailable {
                let count = stream.read(&buffer, maxLength: buffer.count)
                if count <= 0 { break }
                sent.append(buffer, count: count)
            }
            stream.close()
        }
        let fields = (try? JSONSerialization.jsonObject(with: sent) as? [String: String]) ?? [:]
        Self.requests.append((request, fields))

        if let failure = Self.failure {
            client?.urlProtocol(self, didFailWithError: failure)
            return
        }
        let response = HTTPURLResponse(
            url: request.url!, statusCode: Self.status, httpVersion: nil, headerFields: nil
        )!
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: Data(Self.body.utf8))
        client?.urlProtocolDidFinishLoading(self)
    }
}

private let sessionJSON = """
{"success":true,"token":"abc","bookings":[],
 "profile":{"id":"u1","name":"Sam","email":"sam@example.test","phone":null,"emailVerified":false}}
"""

final class AccountServiceTests: XCTestCase {
    private var service: TyreRescueAccountService!

    override func setUp() {
        StubProtocol.reset()
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [StubProtocol.self]
        service = TyreRescueAccountService(
            baseURL: URL(string: "https://accounts.invalid")!,
            urlSession: URLSession(configuration: configuration)
        )
    }

    private func assertThrows(
        _ expected: AccountError, _ work: () async throws -> Void,
        file: StaticString = #filePath, line: UInt = #line
    ) async {
        do {
            try await work()
            XCTFail("Expected \(expected)", file: file, line: line)
        } catch {
            XCTAssertEqual(error as? AccountError, expected, file: file, line: line)
        }
    }

    func testRegisterSendsTheDetailsAndReadsTheSession() async throws {
        StubProtocol.body = sessionJSON
        let session = try await service.register(name: "Sam", email: "sam@example.test", password: "Passw0rdX")

        XCTAssertEqual(session.token, "abc")
        XCTAssertEqual(session.account.id, "u1")
        XCTAssertFalse(session.account.emailVerified)
        let sent = try XCTUnwrap(StubProtocol.requests.first)
        XCTAssertEqual(sent.request.httpMethod, "POST")
        XCTAssertEqual(sent.request.url?.path, "/api/mobile/customer/auth/register")
        XCTAssertNil(sent.request.value(forHTTPHeaderField: "Authorization"))
        XCTAssertEqual(sent.body, ["name": "Sam", "email": "sam@example.test", "password": "Passw0rdX"])
    }

    func testEachActionUsesItsOwnRoute() async throws {
        StubProtocol.body = sessionJSON
        _ = try await service.signIn(email: "sam@example.test", password: "x")
        StubProtocol.body = #"{"success":true,"message":"ok"}"#
        try await service.requestPasswordReset(email: "sam@example.test")
        try await service.resendVerification(token: "abc")
        try await service.deleteAccount(token: "abc", password: "x")
        StubProtocol.body = sessionJSON
        _ = try await service.profile(token: "abc")

        XCTAssertEqual(StubProtocol.requests.map { "\($0.request.httpMethod!) \($0.request.url!.path)" }, [
            "POST /api/mobile/customer/auth/login",
            "POST /api/mobile/customer/auth/forgot-password",
            "POST /api/mobile/customer/auth/resend-verification",
            "DELETE /api/mobile/customer/account",
            "GET /api/mobile/customer/me"
        ])
        XCTAssertEqual(StubProtocol.requests[2].body, [:])
        XCTAssertEqual(StubProtocol.requests[3].body, ["password": "x", "confirmation": "DELETE"])
        XCTAssertEqual(StubProtocol.requests[4].request.value(forHTTPHeaderField: "Authorization"), "Bearer abc")
    }

    func testAWrongPasswordShowsTheServersMessage() async {
        StubProtocol.status = 401
        StubProtocol.body = #"{"error":"Invalid email or password"}"#
        await assertThrows(.server("Invalid email or password")) {
            _ = try await self.service.signIn(email: "sam@example.test", password: "x")
        }
    }

    func testARejectedTokenIsToldApart() async {
        StubProtocol.status = 401
        StubProtocol.body = #"{"error":"Unauthorized"}"#
        await assertThrows(.sessionRejected) { _ = try await self.service.profile(token: "abc") }
    }

    func testRateLimitsOfflineAndStrangeAnswers() async {
        StubProtocol.status = 429
        await assertThrows(.rateLimited) { try await self.service.requestPasswordReset(email: "a@b.test") }

        StubProtocol.status = 200
        StubProtocol.body = "<html>maintenance</html>"
        await assertThrows(.unexpected) { try await self.service.requestPasswordReset(email: "a@b.test") }

        StubProtocol.failure = URLError(.notConnectedToInternet)
        await assertThrows(.offline) { _ = try await self.service.profile(token: "abc") }
    }
}

private final class FakeAccounts: AccountServicing, @unchecked Sendable {
    var session = AccountSession(token: "abc", account: Account(id: "u1", name: "Sam", email: "sam@example.test", emailVerified: false))
    var failure: AccountError?
    var deleted: [String] = []
    var emails: [String] = []

    private func check() throws {
        if let failure { throw failure }
    }

    func register(name: String, email: String, password: String) async throws -> AccountSession {
        try check()
        emails.append(email)
        return session
    }

    func signIn(email: String, password: String) async throws -> AccountSession {
        try check()
        emails.append(email)
        return session
    }

    func requestPasswordReset(email: String) async throws {
        try check()
        emails.append(email)
    }

    func resendVerification(token: String) async throws { try check() }

    func profile(token: String) async throws -> Account {
        try check()
        return session.account
    }

    func deleteAccount(token: String, password: String) async throws {
        try check()
        deleted.append(token)
    }
}

private final class MemorySessionStore: SessionStoring {
    var session: AccountSession?

    func load() -> AccountSession? { session }
    func save(_ session: AccountSession) { self.session = session }
    func clear() { session = nil }
}

/// A token shaped like the server's, expiring at the given time.
private func token(expiring date: Date) -> String {
    let claims = Data("{\"exp\":\(Int(date.timeIntervalSince1970))}".utf8)
        .base64EncodedString()
        .replacingOccurrences(of: "=", with: "")
    return "header.\(claims).signature"
}

@MainActor
final class AccountControllerTests: XCTestCase {
    private let service = FakeAccounts()
    private let store = MemorySessionStore()
    private let registry = LibraryRegistry(defaults: UserDefaults(suiteName: UUID().uuidString)!)
    private let now = Date(timeIntervalSince1970: 1_800_000_000)

    private func makeController() -> AccountController {
        AccountController(service: service, store: store, libraries: registry, now: { [now] in now })
    }

    private func signedIn(expiresIn seconds: TimeInterval = 3600) -> AccountController {
        var session = service.session
        session.account.emailVerified = true
        session.token = token(expiring: now.addingTimeInterval(seconds))
        service.session = session
        store.session = session
        return makeController()
    }

    func testRegisteringWaitsForTheEmailToBeConfirmed() async throws {
        let accounts = makeController()
        XCTAssertEqual(accounts.stage, .signedOut)

        try await accounts.register(name: " Sam ", email: " Sam@Example.test ", password: "Passw0rdX")
        XCTAssertEqual(accounts.stage, .awaitingVerification)
        XCTAssertEqual(service.emails, ["sam@example.test"])
        XCTAssertNotNil(store.session)

        service.session.account.emailVerified = true
        try await accounts.refresh()
        XCTAssertEqual(accounts.stage, .signedIn)
        XCTAssertEqual(makeController().stage, .signedIn) // after a relaunch
    }

    func testAFailedSignInStaysSignedOut() async {
        service.failure = .server("Invalid email or password")
        let accounts = makeController()
        try? await accounts.signIn(email: "sam@example.test", password: "x")
        XCTAssertEqual(accounts.stage, .signedOut)
        XCTAssertNil(store.session)
    }

    func testARevokedSessionSignsOutAndSaysWhy() async throws {
        let accounts = signedIn()
        service.failure = .sessionRejected
        try await accounts.refresh()
        XCTAssertEqual(accounts.stage, .signedOut)
        XCTAssertNil(store.session)
        XCTAssertNotNil(accounts.notice)
    }

    func testAnExpiredTokenKeepsAConfirmedAccountSignedIn() async throws {
        let accounts = signedIn(expiresIn: -60)
        service.failure = .sessionRejected
        try await accounts.refresh()
        XCTAssertEqual(accounts.stage, .signedIn)
    }

    func testBeingOfflineSignsNobodyOut() async {
        let accounts = signedIn()
        service.failure = .offline
        try? await accounts.refresh()
        XCTAssertEqual(accounts.stage, .signedIn)
    }

    func testSigningOutForgetsTheSession() {
        let accounts = signedIn()
        accounts.signOut()
        XCTAssertEqual(accounts.stage, .signedOut)
        XCTAssertNil(store.session)
        XCTAssertNil(accounts.notice)
    }

    func testDeletingTheAccountSignsOutAndFreesItsReceipts() async throws {
        let accounts = signedIn()
        XCTAssertEqual(registry.folder(for: "u1"), LibraryRegistry.original)

        try await accounts.deleteAccount(password: "Passw0rdX")

        XCTAssertEqual(service.deleted.count, 1)
        XCTAssertEqual(accounts.stage, .signedOut)
        XCTAssertEqual(registry.folder(for: "u2"), LibraryRegistry.original)
    }

    func testAFailedDeletionChangesNothing() async {
        let accounts = signedIn()
        service.failure = .server("Invalid email or password")
        try? await accounts.deleteAccount(password: "wrong")
        XCTAssertEqual(accounts.stage, .signedIn)
        XCTAssertTrue(service.deleted.isEmpty)
    }
}

final class AccountStorageTests: XCTestCase {
    func testEachAccountHasItsOwnReceipts() {
        let registry = LibraryRegistry(defaults: UserDefaults(suiteName: UUID().uuidString)!)

        let first = registry.folder(for: "a")
        let second = registry.folder(for: "b")

        XCTAssertEqual(first, LibraryRegistry.original)
        XCTAssertNotEqual(second, first)
        XCTAssertEqual(registry.folder(for: "a"), first)
        XCTAssertEqual(registry.folder(for: "b"), second)

        registry.release("b")
        XCTAssertEqual(registry.folder(for: "c"), second)
    }

    func testTheSessionSurvivesInTheKeychain() {
        let store = KeychainSessionStore(service: "slipvault.tests.\(UUID().uuidString)")
        defer { store.clear() }
        XCTAssertNil(store.load())

        let session = AccountSession(token: "abc", account: Account(id: "u1", name: "Sam", email: "sam@example.test", emailVerified: true))
        store.save(session)
        XCTAssertEqual(store.load(), session)

        store.clear()
        XCTAssertNil(store.load())
    }

    func testPasswordRulesMatchTheServer() {
        XCTAssertTrue(PasswordRules.isAcceptable("Passw0rdX"))
        for weak in ["Pw0rd", "password1", "PASSWORD1", "Password", "Aa1" + String(repeating: "x", count: 70)] {
            XCTAssertFalse(PasswordRules.isAcceptable(weak), weak)
        }
    }
}
