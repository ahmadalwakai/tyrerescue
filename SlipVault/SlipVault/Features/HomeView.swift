import SwiftData
import SwiftUI

struct HomeView: View {
    @Environment(AppRouter.self) private var router
    @Query(sort: \Receipt.createdAt, order: .reverse) private var receipts: [Receipt]

    private var thisMonth: Int {
        receipts.filter {
            !$0.needsReview && Calendar.current.isDate($0.date, equalTo: .now, toGranularity: .month)
        }.count
    }

    var body: some View {
        NavigationStack {
            Group {
                if receipts.isEmpty {
                    ContentUnavailableView {
                        Label("No Receipts Yet", systemImage: "doc.viewfinder")
                    } description: {
                        Text("Scan your first receipt. Everything stays on this device.")
                    } actions: {
                        Button("Scan a Receipt") { router.tab = .scan }
                            .buttonStyle(.borderedProminent)
                    }
                } else {
                    list
                }
            }
            .navigationTitle("SlipVault")
        }
    }

    private var list: some View {
        let favourites = receipts.filter(\.isFavorite)
        return List {
            Section("Summary") {
                LabeledContent("All Transactions", value: "\(receipts.count)")
                LabeledContent("Needs Review", value: "\(receipts.filter(\.needsReview).count)")
                LabeledContent("Dated This Month", value: "\(thisMonth)")
                LabeledContent("Favourites", value: "\(favourites.count)")
            }
            Section {
                Button("Scan a Receipt", systemImage: "doc.viewfinder") { router.tab = .scan }
            }
            if !favourites.isEmpty {
                section("Favourites", Array(favourites.prefix(5)))
            }
            section("Recently Added", Array(receipts.prefix(5)))
        }
    }

    private func section(_ title: String, _ items: [Receipt]) -> some View {
        Section(title) {
            ForEach(items) { receipt in
                Button {
                    router.open(receipt.id)
                } label: {
                    TransactionCard(receipt: receipt)
                }
                .buttonStyle(.plain)
            }
        }
    }
}
