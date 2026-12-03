import Foundation
import Observation

enum AppTab: String, Hashable {
    case home, transactions, scan, settings
}

@MainActor
@Observable
final class AppRouter {
    var tab: AppTab = .home
    var selectedReceiptID: UUID?
    /// A new capture whose extracted data is to be reviewed once it is read.
    var pendingReviewID: UUID?

    init() {
        #if DEBUG
        // Lets the build script open a given tab for its screenshots.
        if let name = UserDefaults.standard.string(forKey: "initialTab"), let start = AppTab(rawValue: name) {
            tab = start
        }
        #endif
    }

    func open(_ receiptID: UUID) {
        selectedReceiptID = receiptID
        tab = .transactions
    }
}
