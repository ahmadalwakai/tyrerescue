import SwiftData
import SwiftUI

/// One transaction with its items, its images and the text read from them.
struct TransactionDetailView: View {
    private enum ExportAction {
        case sharePDF, shareImages, print
    }

    /// The form being edited.
    struct Editing: Identifiable {
        let id = UUID()
        let form: TransactionForm
    }

    let receipt: Receipt
    let onDelete: () -> Void

    // Not private: that would make the memberwise initialiser private.
    @Environment(AppServices.self) var services
    @Environment(AppRouter.self) var router
    @Environment(RecognitionCoordinator.self) var recognition

    @State var editing: Editing?
    @State var isEditingText = false
    @State var isConfirmingDelete = false
    @State var isExporting = false
    @State var showsOriginal = false
    @State var share: ShareItem?
    @State var alert: AppAlert?

    private var hasPages: Bool { !receipt.pages.isEmpty }
    private var isReading: Bool { recognition.running.contains(receipt.id) }

    var body: some View {
        // A deleted model must not be read.
        if receipt.modelContext == nil {
            Color.clear
        } else {
            content
        }
    }

    /// True for a new capture once its text has been read.
    private var isReadyForReview: Bool {
        router.pendingReviewID == receipt.id && !isReading && receipt.recognitionState != .pending
    }

    private var content: some View {
        GeometryReader { geometry in
            if hasPages, geometry.size.width >= 760 {
                HStack(spacing: 0) {
                    ReceiptPagesView(receipt: receipt, showsOriginal: $showsOriginal)
                        .padding(.vertical)
                    Divider()
                    ScrollView { information }
                        .frame(width: 360)
                }
            } else {
                // The transaction comes first; the images follow it.
                ScrollView {
                    VStack(spacing: 0) {
                        information
                        if hasPages {
                            ReceiptPagesView(receipt: receipt, showsOriginal: $showsOriginal)
                                .frame(height: max(320, geometry.size.height * 0.6))
                                .padding(.bottom)
                        }
                    }
                }
            }
        }
        .overlay {
            if isExporting {
                ProgressView("Preparing…")
                    .padding(24)
                    .background(.regularMaterial, in: RoundedRectangle(cornerRadius: 16))
            }
        }
        .navigationTitle(receipt.displayTitle)
        .navigationBarTitleDisplayMode(.inline)
        .toolbar { toolbar }
        .onChange(of: isReadyForReview, initial: true) { _, isReady in
            guard isReady else { return }
            router.pendingReviewID = nil
            if receipt.needsReview { startEditing() }
        }
        .sheet(item: $editing) { draft in
            TransactionEditorView(
                heading: receipt.needsReview ? "Review Transaction" : "Edit Transaction",
                form: draft.form,
                receiptText: receipt.text
            ) { form in
                try services.transactions.save(form, to: receipt)
            }
        }
        .sheet(isPresented: $isEditingText) {
            EditTextView(text: receipt.text) { text in
                try services.library.setEditedText(text, for: receipt)
            }
        }
        .sheet(item: $share) { item in
            ActivityView(urls: item.urls)
        }
        .alert("Delete This Transaction?", isPresented: $isConfirmingDelete) {
            Button("Delete", role: .destructive, action: onDelete)
            Button("Cancel", role: .cancel) {}
        } message: {
            Text("The transaction and its files are removed from this device. This can't be undone.")
        }
        .appAlert($alert)
    }

    @ToolbarContentBuilder
    private var toolbar: some ToolbarContent {
        ToolbarItemGroup(placement: .primaryAction) {
            Button {
                perform { try services.library.toggleFavorite(receipt) }
            } label: {
                Label(
                    receipt.isFavorite ? "Remove from Favourites" : "Add to Favourites",
                    systemImage: receipt.isFavorite ? "star.fill" : "star"
                )
            }
            Menu {
                Button("Share PDF", systemImage: "doc.richtext") { export(.sharePDF) }
                if !receipt.isPDF {
                    Button("Share Images", systemImage: "photo") { export(.shareImages) }
                }
                Button("Print", systemImage: "printer") { export(.print) }
            } label: {
                Label("Share and Print", systemImage: "square.and.arrow.up")
            }
            .disabled(!hasPages || isExporting)
            Menu {
                Button("Edit Transaction", systemImage: "pencil") { startEditing() }
                    .disabled(isReading)
                Button("Delete Transaction", systemImage: "trash", role: .destructive) { isConfirmingDelete = true }
            } label: {
                Label("More", systemImage: "ellipsis.circle")
            }
        }
    }

    private var information: some View {
        VStack(alignment: .leading, spacing: 16) {
            if receipt.needsReview {
                reviewPrompt
            } else {
                transactionBox
                itemsBox
                amountsBox
                Button("Edit Transaction", systemImage: "pencil") { startEditing() }
                    .disabled(isReading)
            }
            if !receipt.notes.isEmpty {
                GroupBox("Notes") {
                    Text(receipt.notes)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .textSelection(.enabled)
                        .padding(.top, 4)
                }
            }
            GroupBox("Receipt Text") {
                textSection
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.top, 4)
            }
        }
        .padding()
    }

    private var reviewPrompt: some View {
        GroupBox {
            VStack(alignment: .leading, spacing: 12) {
                Label("Needs Review", systemImage: "exclamationmark.circle")
                    .font(.headline)
                Text("Check what was read from this receipt, fill in anything missing, then save it.")
                    .foregroundStyle(.secondary)
                if isReading {
                    ProgressView("Reading text…")
                } else {
                    Button("Review Transaction") { startEditing() }
                        .buttonStyle(.borderedProminent)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        }
    }

    private var transactionBox: some View {
        let day = receipt.transactionDay.flatMap { DayText.date(from: $0) }
        return GroupBox("Transaction") {
            VStack(spacing: 8) {
                detailRow("Merchant", receipt.merchantName)
                detailRow("Date", day?.receiptDay)
                detailRow("Time", receipt.transactionTime)
                detailRow("Items", ItemCount.label(receipt.itemCount))
                detailRow("Category", receipt.category?.name ?? "None")
                detailRow("Payment", receipt.paymentMethod)
                detailRow("Receipt No.", receipt.receiptNumber)
            }
            .padding(.top, 4)
        }
    }

    /// A value that is not known has no row.
    @ViewBuilder
    private func detailRow(_ label: String, _ value: String?) -> some View {
        if let value {
            LabeledContent(label, value: value)
        }
    }

    private var itemsBox: some View {
        GroupBox("Line Items") {
            VStack(alignment: .leading, spacing: 10) {
                if receipt.lineItems.isEmpty {
                    Text("No items listed.").foregroundStyle(.secondary)
                }
                ForEach(receipt.orderedLineItems) { item in
                    HStack(alignment: .firstTextBaseline) {
                        VStack(alignment: .leading, spacing: 2) {
                            Text(item.name)
                            Text(quantityText(item)).font(.footnote).foregroundStyle(.secondary)
                        }
                        Spacer(minLength: 8)
                        Text(Money.text(item.totalPrice, currency: receipt.currencyCode)).monospacedDigit()
                    }
                    .accessibilityElement(children: .combine)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.top, 4)
        }
    }

    private func quantityText(_ item: LineItem) -> String {
        let quantity = "Qty \(Money.stored(item.quantity) ?? "1")"
        guard let unit = item.unitPrice else { return quantity }
        return "\(quantity) × \(Money.text(unit, currency: receipt.currencyCode))"
    }

    private var amountsBox: some View {
        let currency = receipt.currencyCode
        return GroupBox("Amounts") {
            VStack(spacing: 8) {
                detailRow("Subtotal", receipt.subtotal.map { Money.text($0, currency: currency) })
                detailRow("VAT", receipt.vatAmount.map { Money.text($0, currency: currency) })
                LabeledContent("Total", value: receipt.totalAmount.map { Money.text($0, currency: currency) } ?? "None")
                    .font(.headline)
            }
            .padding(.top, 4)
        }
    }

    @ViewBuilder
    private var textSection: some View {
        VStack(alignment: .leading, spacing: 12) {
            if isReading {
                ProgressView("Reading text…")
            } else if hasPages, receipt.recognitionState == .failed {
                Label("The text couldn't be read.", systemImage: "exclamationmark.triangle")
            }

            if receipt.text.isEmpty {
                if !isReading, receipt.recognitionState == .done {
                    Text(hasPages ? "No text was found." : "No text yet.")
                        .foregroundStyle(.secondary)
                }
            } else {
                Text(receipt.text)
                    .font(.callout.monospaced())
                    .textSelection(.enabled)
            }

            if receipt.editedText != nil {
                Text("Edited by you.").font(.footnote).foregroundStyle(.secondary)
            }

            Button("Edit Text") { isEditingText = true }
                .disabled(isReading)
            if receipt.editedText != nil {
                Button("Restore Recognised Text") {
                    perform { try services.library.useRecognizedText(for: receipt) }
                }
            }
            if hasPages {
                Button("Read Text Again") { recognition.start(receipt.id) }
                    .disabled(isReading)
            }
            if !receipt.needsReview, !receipt.text.isEmpty {
                // Opens the editor; the saved values change only on Save.
                Button("Extract Again From Text") { startEditing(extractAgain: true) }
                    .disabled(isReading)
            }
        }
    }

    private func startEditing(extractAgain: Bool = false) {
        do {
            editing = Editing(form: try services.transactions.form(for: receipt, extractAgain: extractAgain))
        } catch {
            alert = AppAlert(error, title: "Couldn't Open")
        }
    }

    private func perform(_ change: () throws -> Void) {
        do {
            try change()
        } catch {
            alert = AppAlert(error, title: "Couldn't Save")
        }
    }

    private func export(_ action: ExportAction) {
        guard !isExporting else { return }
        isExporting = true
        let job = ExportJob(receipt: receipt, files: services.files, useOriginals: showsOriginal)
        Task {
            defer { isExporting = false }
            do {
                switch action {
                case .shareImages:
                    let urls = try await Task.detached { try ReceiptExporter.images(for: job) }.value
                    share = ShareItem(urls: urls)
                case .sharePDF:
                    let url = try await Task.detached { try ReceiptExporter.pdf(for: job) }.value
                    share = ShareItem(urls: [url])
                case .print:
                    let url = try await Task.detached { try ReceiptExporter.pdf(for: job) }.value
                    try Printer.print(url, jobName: job.name)
                }
            } catch {
                alert = AppAlert(error, title: "Export Failed")
            }
        }
    }
}
