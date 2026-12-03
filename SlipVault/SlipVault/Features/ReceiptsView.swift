import SwiftData
import SwiftUI

struct ReceiptsView: View {
    @Environment(AppServices.self) private var services
    @Environment(AppRouter.self) private var router
    @Query private var receipts: [Receipt]
    @Query(sort: \ReceiptCategory.name) private var categories: [ReceiptCategory]

    @State private var query = ReceiptQuery()
    @State private var isFiltering = false
    @State private var newReceipt: NewReceipt?
    @State private var pendingDelete: Receipt?
    @State private var alert: AppAlert?

    /// The id is fixed when the form opens, so saving it twice adds one receipt.
    private struct NewReceipt: Identifiable {
        let id = UUID()
    }

    var body: some View {
        @Bindable var router = router
        let results = query.apply(to: receipts)

        NavigationSplitView {
            Group {
                if receipts.isEmpty {
                    ContentUnavailableView {
                        Label("No Receipts", systemImage: "doc.text")
                    } description: {
                        Text("Scan or import a receipt, or add one by hand.")
                    } actions: {
                        Button("Scan or Import") { router.tab = .scan }
                            .buttonStyle(.borderedProminent)
                        Button("Add by Hand") { newReceipt = NewReceipt() }
                    }
                } else {
                    List(selection: $router.selectedReceiptID) {
                        ForEach(results) { receipt in
                            NavigationLink(value: receipt.id) {
                                ReceiptRow(receipt: receipt)
                            }
                            .swipeActions(edge: .trailing, allowsFullSwipe: false) {
                                Button("Delete", systemImage: "trash") { pendingDelete = receipt }
                                    .tint(.red)
                            }
                            .swipeActions(edge: .leading) {
                                Button(
                                    receipt.isFavorite ? "Unfavourite" : "Favourite",
                                    systemImage: receipt.isFavorite ? "star.slash" : "star"
                                ) {
                                    toggleFavorite(receipt)
                                }
                                .tint(.orange)
                            }
                        }
                    }
                    .overlay {
                        if results.isEmpty {
                            ContentUnavailableView {
                                Label("No Matches", systemImage: "magnifyingglass")
                            } description: {
                                Text("No receipt matches your search and filters.")
                            } actions: {
                                Button("Clear Search and Filters") { query = ReceiptQuery(sort: query.sort) }
                            }
                        }
                    }
                }
            }
            .navigationTitle("Receipts")
            .searchable(text: $query.searchText, prompt: "Merchant, title or text")
            .toolbar {
                ToolbarItem(placement: .primaryAction) {
                    Button {
                        isFiltering = true
                    } label: {
                        Label(
                            "Filter and Sort",
                            systemImage: query.hasFilters
                                ? "line.3.horizontal.decrease.circle.fill"
                                : "line.3.horizontal.decrease.circle"
                        )
                    }
                }
                ToolbarItem(placement: .primaryAction) {
                    Button("Add by Hand", systemImage: "plus") { newReceipt = NewReceipt() }
                }
            }
        } detail: {
            if let receipt = receipts.first(where: { $0.id == router.selectedReceiptID }) {
                ReceiptDetailView(receipt: receipt) { delete(receipt) }
                    .id(receipt.id)
            } else {
                ContentUnavailableView("Select a Receipt", systemImage: "doc.text")
            }
        }
        .sheet(isPresented: $isFiltering) {
            FilterView(query: $query, categories: categories)
        }
        .sheet(item: $newReceipt) { draft in
            EditReceiptView(heading: "New Receipt", fields: ReceiptFields()) { fields in
                let receipt = try services.library.createManual(id: draft.id, fields: fields)
                router.selectedReceiptID = receipt.id
            }
        }
        .alert(
            "Delete This Receipt?",
            isPresented: Binding(get: { pendingDelete != nil }, set: { if !$0 { pendingDelete = nil } }),
            presenting: pendingDelete
        ) { receipt in
            Button("Delete", role: .destructive) { delete(receipt) }
            Button("Cancel", role: .cancel) {}
        } message: { _ in
            Text("The receipt and its files are removed from this device. This can't be undone.")
        }
        .onChange(of: categories.map(\.id)) { _, ids in
            if let selected = query.categoryID, !ids.contains(selected) {
                query.categoryID = nil
            }
        }
        .appAlert($alert)
    }

    private func toggleFavorite(_ receipt: Receipt) {
        do {
            try services.library.toggleFavorite(receipt)
        } catch {
            alert = AppAlert(error, title: "Couldn't Save")
        }
    }

    private func delete(_ receipt: Receipt) {
        if router.selectedReceiptID == receipt.id {
            router.selectedReceiptID = nil
        }
        Task {
            // Let the detail view close before its model goes away.
            try? await Task.sleep(for: .milliseconds(350))
            guard receipt.modelContext != nil else { return }
            do {
                try services.library.delete(receipt)
            } catch {
                alert = AppAlert(error, title: "Couldn't Delete")
            }
        }
    }
}

private struct FilterView: View {
    @Binding var query: ReceiptQuery
    let categories: [ReceiptCategory]
    @Environment(\.dismiss) var dismiss

    var body: some View {
        NavigationStack {
            Form {
                Section("Sort") {
                    Picker("Order", selection: $query.sort) {
                        ForEach(ReceiptSort.allCases) { Text($0.label).tag($0) }
                    }
                }
                Section("Filter") {
                    Toggle("Favourites Only", isOn: $query.favoritesOnly)
                    Picker("Category", selection: $query.categoryID) {
                        Text("All").tag(UUID?.none)
                        ForEach(categories) { category in
                            Text(category.name).tag(UUID?.some(category.id))
                        }
                    }
                    Picker("Date", selection: $query.dateFilter) {
                        ForEach(DateFilter.allCases) { Text($0.label).tag($0) }
                    }
                    if query.dateFilter == .custom {
                        DatePicker("From", selection: $query.from, displayedComponents: .date)
                        DatePicker("To", selection: $query.to, in: query.from..., displayedComponents: .date)
                    }
                }
                Section {
                    Button("Reset Filters") {
                        query = ReceiptQuery(searchText: query.searchText, sort: query.sort)
                    }
                    .disabled(!query.hasFilters)
                }
            }
            .navigationTitle("Filter and Sort")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button("Done") { dismiss() }
                }
            }
        }
        .presentationDetents([.medium, .large])
    }
}
