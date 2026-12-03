import SwiftData
import SwiftUI

struct ReceiptDetailView: View {
    private enum ExportAction {
        case sharePDF, shareImages, print
    }

    let receipt: Receipt
    let onDelete: () -> Void

    // Not private: that would make the memberwise initialiser private.
    @Environment(AppServices.self) var services
    @Environment(RecognitionCoordinator.self) var recognition

    @State var isEditing = false
    @State var isEditingText = false
    @State var isConfirmingDelete = false
    @State var isExporting = false
    @State var showsOriginal = false
    @State var share: ShareItem?
    @State var alert: AppAlert?

    private var hasPages: Bool { !receipt.pages.isEmpty }

    var body: some View {
        // A deleted model must not be read.
        if receipt.modelContext == nil {
            Color.clear
        } else {
            content
        }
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
                ScrollView {
                    VStack(spacing: 0) {
                        if hasPages {
                            ReceiptPagesView(receipt: receipt, showsOriginal: $showsOriginal)
                                .frame(height: max(320, geometry.size.height * 0.6))
                        }
                        information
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
        .sheet(isPresented: $isEditing) {
            EditReceiptView(heading: "Edit Receipt", fields: ReceiptFields(receipt)) { fields in
                try services.library.update(receipt, with: fields)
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
        .alert("Delete This Receipt?", isPresented: $isConfirmingDelete) {
            Button("Delete", role: .destructive, action: onDelete)
            Button("Cancel", role: .cancel) {}
        } message: {
            Text("The receipt and its files are removed from this device. This can't be undone.")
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
                Button("Edit Details", systemImage: "pencil") { isEditing = true }
                Button("Delete Receipt", systemImage: "trash", role: .destructive) { isConfirmingDelete = true }
            } label: {
                Label("More", systemImage: "ellipsis.circle")
            }
        }
    }

    private var information: some View {
        VStack(alignment: .leading, spacing: 16) {
            GroupBox("Details") {
                VStack(spacing: 8) {
                    LabeledContent("Merchant", value: receipt.merchant.isEmpty ? "Not set" : receipt.merchant)
                    LabeledContent("Date", value: receipt.date.receiptDay)
                    LabeledContent("Category", value: receipt.category?.name ?? "None")
                    if !receipt.notes.isEmpty {
                        Text(receipt.notes)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .textSelection(.enabled)
                    }
                    Button("Edit Details") { isEditing = true }
                        .frame(maxWidth: .infinity, alignment: .leading)
                }
                .padding(.top, 4)
            }
            GroupBox("Text") {
                textSection
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.top, 4)
            }
        }
        .padding()
    }

    @ViewBuilder
    private var textSection: some View {
        VStack(alignment: .leading, spacing: 12) {
            if recognition.running.contains(receipt.id) {
                ProgressView("Reading text…")
            } else if hasPages, receipt.recognitionState == .failed {
                Label("The text couldn't be read.", systemImage: "exclamationmark.triangle")
            }

            if receipt.text.isEmpty {
                if !recognition.running.contains(receipt.id), receipt.recognitionState == .done {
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
                .disabled(recognition.running.contains(receipt.id))
            if receipt.editedText != nil {
                Button("Restore Recognised Text") {
                    perform { try services.library.useRecognizedText(for: receipt) }
                }
            }
            if hasPages {
                Button("Read Text Again") { recognition.start(receipt.id) }
                    .disabled(recognition.running.contains(receipt.id))
            }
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
