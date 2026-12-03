import SwiftUI

struct AppAlert: Identifiable {
    let id = UUID()
    var title: String
    var message: String
    /// When set, the alert offers "Try Again" and "Discard".
    var retry: (() -> Void)?

    init(title: String, message: String, retry: (() -> Void)? = nil) {
        self.title = title
        self.message = message
        self.retry = retry
    }

    init(_ error: Error, title: String = "Something Went Wrong") {
        self.init(title: title, message: error.localizedDescription)
    }
}

extension View {
    func appAlert(_ alert: Binding<AppAlert?>) -> some View {
        self.alert(
            alert.wrappedValue?.title ?? "",
            isPresented: Binding(
                get: { alert.wrappedValue != nil },
                set: { if !$0 { alert.wrappedValue = nil } }
            ),
            presenting: alert.wrappedValue
        ) { presented in
            if let retry = presented.retry {
                Button("Try Again", action: retry)
                Button("Discard", role: .destructive) {}
            } else {
                Button("OK", role: .cancel) {}
            }
        } message: { presented in
            Text(presented.message)
        }
    }
}
