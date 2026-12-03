import SwiftData
import SwiftUI

/// Adds or edits a receipt's details. Changes are applied only on Save.
struct EditReceiptView: View {
    let heading: String
    let onSave: (ReceiptFields) throws -> Void
    private let initial: ReceiptFields

    @State private var fields: ReceiptFields
    @State private var isSaving = false
    @State private var alert: AppAlert?
    @Environment(\.dismiss) private var dismiss
    @Query(sort: \ReceiptCategory.name) private var categories: [ReceiptCategory]

    init(heading: String, fields: ReceiptFields, onSave: @escaping (ReceiptFields) throws -> Void) {
        self.heading = heading
        self.onSave = onSave
        self.initial = fields
        _fields = State(initialValue: fields)
    }

    var body: some View {
        NavigationStack {
            Form {
                Section("Details") {
                    TextField("Title", text: $fields.title)
                    TextField("Merchant", text: $fields.merchant)
                    DatePicker("Date", selection: $fields.date, displayedComponents: .date)
                    Picker("Category", selection: $fields.categoryID) {
                        Text("None").tag(UUID?.none)
                        ForEach(categories) { category in
                            Text(category.name).tag(UUID?.some(category.id))
                        }
                    }
                }
                Section("Notes") {
                    TextField("Notes", text: $fields.notes, axis: .vertical)
                        .lineLimit(3...12)
                }
            }
            .navigationTitle(heading)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel") { dismiss() }
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button("Save", action: save).disabled(isSaving)
                }
            }
            .interactiveDismissDisabled(fields != initial)
            .appAlert($alert)
        }
    }

    private func save() {
        guard !isSaving else { return }
        isSaving = true
        do {
            try onSave(fields)
            dismiss()
        } catch {
            isSaving = false
            alert = AppAlert(error, title: "Couldn't Save")
        }
    }
}

/// Corrects the recognised text by hand.
struct EditTextView: View {
    let onSave: (String) throws -> Void
    private let initial: String

    @State private var text: String
    @State private var alert: AppAlert?
    @Environment(\.dismiss) private var dismiss

    init(text: String, onSave: @escaping (String) throws -> Void) {
        self.onSave = onSave
        self.initial = text
        _text = State(initialValue: text)
    }

    var body: some View {
        NavigationStack {
            TextEditor(text: $text)
                .font(.body.monospaced())
                .autocorrectionDisabled()
                .padding(.horizontal)
                .accessibilityLabel("Receipt text")
                .navigationTitle("Edit Text")
                .navigationBarTitleDisplayMode(.inline)
                .toolbar {
                    ToolbarItem(placement: .cancellationAction) {
                        Button("Cancel") { dismiss() }
                    }
                    ToolbarItem(placement: .confirmationAction) {
                        Button("Save") {
                            do {
                                try onSave(text)
                                dismiss()
                            } catch {
                                alert = AppAlert(error, title: "Couldn't Save")
                            }
                        }
                    }
                }
                .interactiveDismissDisabled(text != initial)
                .appAlert($alert)
        }
    }
}
