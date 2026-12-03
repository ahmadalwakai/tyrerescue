import SwiftUI

private let privacyPolicy = URL(string: "https://www.tyrerescue.uk/privacy-policy")!

/// Runs one request at a time and keeps what to tell the user about it.
@MainActor
@Observable
final class AccountRequest {
    private(set) var isRunning = false
    var failure: String?
    var success: String?

    func run(_ work: @escaping @MainActor () async throws -> Void) {
        guard !isRunning else { return }
        isRunning = true
        failure = nil
        success = nil
        Task {
            do {
                try await work()
            } catch {
                failure = error.localizedDescription
            }
            isRunning = false
        }
    }
}

private struct RequestMessages: View {
    let request: AccountRequest

    var body: some View {
        if let failure = request.failure {
            Text(failure).font(.callout).foregroundStyle(.red)
        }
        if let success = request.success {
            Text(success).font(.callout)
        }
    }
}

private struct SubmitButton: View {
    let title: String
    let request: AccountRequest
    let isEnabled: Bool
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            HStack {
                Text(title).bold()
                Spacer()
                if request.isRunning { ProgressView() }
            }
        }
        .disabled(!isEnabled || request.isRunning)
    }
}

private struct EmailField: View {
    @Binding var email: String

    var body: some View {
        TextField("Email", text: $email)
            .textContentType(.username)
            .keyboardType(.emailAddress)
            .textInputAutocapitalization(.never)
            .autocorrectionDisabled()
    }
}

enum AuthScreen: Hashable {
    case register, forgotPassword
}

/// Everything a signed-out user can do.
struct AuthFlowView: View {
    @State private var path: [AuthScreen] = AuthFlowView.initialPath
    @State private var email = ""

    var body: some View {
        NavigationStack(path: $path) {
            SignInView(email: $email)
                .navigationDestination(for: AuthScreen.self) { screen in
                    switch screen {
                    case .register: RegisterView(email: $email)
                    case .forgotPassword: ForgotPasswordView(email: $email)
                    }
                }
        }
    }

    private static var initialPath: [AuthScreen] {
        #if DEBUG
        switch UserDefaults.standard.string(forKey: "uiPreview") {
        case "register": return [.register]
        case "forgot": return [.forgotPassword]
        default: break
        }
        #endif
        return []
    }
}

struct SignInView: View {
    @Environment(AccountController.self) private var accounts
    @Binding var email: String
    @State private var password = ""
    @State private var request = AccountRequest()

    var body: some View {
        Form {
            if let notice = accounts.notice {
                Section { Text(notice) }
            }

            Section {
                EmailField(email: $email)
                SecureField("Password", text: $password)
                    .textContentType(.password)
                    .onSubmit(submit)
            } footer: {
                Text("Sign in with your Tyre Rescue account. Your receipts stay on this device.")
            }

            Section {
                SubmitButton(title: "Sign In", request: request, isEnabled: canSubmit, action: submit)
                RequestMessages(request: request)
            }

            Section {
                NavigationLink("Forgot password?", value: AuthScreen.forgotPassword)
                NavigationLink("Create an account", value: AuthScreen.register)
            }
        }
        .navigationTitle("SlipVault")
    }

    private var canSubmit: Bool {
        email.contains("@") && !password.isEmpty
    }

    private func submit() {
        guard canSubmit else { return }
        request.run { try await accounts.signIn(email: email, password: password) }
    }
}

struct RegisterView: View {
    @Environment(AccountController.self) private var accounts
    @Binding var email: String
    @State private var name = ""
    @State private var password = ""
    @State private var repeated = ""
    @State private var request = AccountRequest()

    var body: some View {
        Form {
            Section {
                TextField("Full name", text: $name)
                    .textContentType(.name)
                EmailField(email: $email)
            }

            Section {
                SecureField("Password", text: $password)
                    .textContentType(.newPassword)
                SecureField("Repeat password", text: $repeated)
                    .textContentType(.newPassword)
                if !repeated.isEmpty, repeated != password {
                    Text("The passwords don't match.").font(.callout).foregroundStyle(.red)
                }
            } footer: {
                Text(PasswordRules.summary)
            }

            Section {
                SubmitButton(title: "Create Account", request: request, isEnabled: canSubmit) {
                    request.run {
                        try await accounts.register(name: name, email: email, password: password)
                    }
                }
                RequestMessages(request: request)
            } footer: {
                Text("This creates a Tyre Rescue account. We'll email you a link to confirm your address.")
            }

            Section {
                Link("Privacy Policy", destination: privacyPolicy)
            }
        }
        .navigationTitle("Create Account")
    }

    private var canSubmit: Bool {
        name.trimmingCharacters(in: .whitespacesAndNewlines).count >= 2
            && email.contains("@")
            && PasswordRules.isAcceptable(password)
            && password == repeated
    }
}

struct ForgotPasswordView: View {
    @Environment(AccountController.self) private var accounts
    @Binding var email: String
    @State private var request = AccountRequest()

    var body: some View {
        Form {
            Section {
                EmailField(email: $email)
            } footer: {
                Text("We'll email you a link. Choose a new password on the page it opens, then sign in here.")
            }

            Section {
                SubmitButton(title: "Send Reset Link", request: request, isEnabled: email.contains("@")) {
                    request.run {
                        try await accounts.requestPasswordReset(email: email)
                        request.success = "If an account exists for that email, a reset link is on its way. The link works for one hour."
                    }
                }
                RequestMessages(request: request)
            }
        }
        .navigationTitle("Reset Password")
    }
}

/// Shown until the email address has been confirmed.
struct VerifyEmailView: View {
    @Environment(AccountController.self) private var accounts
    @State private var request = AccountRequest()
    @State private var isDeleting = false

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    Text("Open the link we sent to \(accounts.account?.email ?? "your email"), then come back here. Check your spam folder too.")
                } footer: {
                    Text("The link works for 24 hours.")
                }

                Section {
                    SubmitButton(title: "I've Confirmed My Email", request: request, isEnabled: true) {
                        request.run {
                            try await accounts.refresh()
                            if accounts.stage == .awaitingVerification {
                                request.failure = "Not confirmed yet. Open the link in the email, then try again."
                            }
                        }
                    }
                    Button("Send the Email Again") {
                        request.run {
                            try await accounts.resendVerification()
                            request.success = "Sent. Check your inbox."
                        }
                    }
                    .disabled(request.isRunning)
                    RequestMessages(request: request)
                }

                Section {
                    Button("Use a Different Account") { accounts.signOut() }
                    Button("Delete Account", role: .destructive) { isDeleting = true }
                }
            }
            .navigationTitle("Confirm Your Email")
            .sheet(isPresented: $isDeleting) { DeleteAccountView() }
        }
    }
}

/// The account rows in Settings.
struct AccountSection: View {
    @Environment(AccountController.self) private var accounts
    @State private var isSigningOut = false
    @State private var isDeleting = false

    var body: some View {
        Section("Account") {
            LabeledContent("Name", value: accounts.account?.name ?? "")
            LabeledContent("Email", value: accounts.account?.email ?? "")
            Button("Sign Out") { isSigningOut = true }
                .confirmationDialog("Sign out of SlipVault?", isPresented: $isSigningOut, titleVisibility: .visible) {
                    Button("Sign Out", role: .destructive) { accounts.signOut() }
                } message: {
                    Text("Your receipts stay on this device and are shown again when you sign back in.")
                }
            Button("Delete Account", role: .destructive) { isDeleting = true }
                // On the button: a modifier on a Section applies to every row.
                .sheet(isPresented: $isDeleting) { DeleteAccountView() }
        }
    }
}

struct DeleteAccountView: View {
    @Environment(AccountController.self) private var accounts
    @Environment(\.dismiss) private var dismiss
    @State private var password = ""
    @State private var request = AccountRequest()

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    Text("This permanently deletes your Tyre Rescue account, so it also stops working on tyrerescue.uk and in the Tyre Rescue app. Booking and payment records that must be kept are retained.")
                    Text("Receipts on this device are not erased. They pass to the next new account that signs in here.")
                }

                Section {
                    SecureField("Your password", text: $password)
                        .textContentType(.password)
                    SubmitButton(title: "Delete My Account", request: request, isEnabled: !password.isEmpty) {
                        request.run { try await accounts.deleteAccount(password: password) }
                    }
                    .tint(.red)
                    RequestMessages(request: request)
                }
            }
            .navigationTitle("Delete Account")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel") { dismiss() }
                        .disabled(request.isRunning)
                }
            }
            .interactiveDismissDisabled(request.isRunning)
        }
    }
}
