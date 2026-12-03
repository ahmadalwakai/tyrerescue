import SwiftData
import SwiftUI

/// Reviews or edits a transaction. Nothing is stored until Save.
struct TransactionEditorView: View {
    let heading: String
    let receiptText: String
    let onSave: (TransactionForm) throws -> Void
    private let initial: TransactionForm

    @State private var form: TransactionForm
    @State private var isSaving = false
    @State private var alert: AppAlert?
    @Environment(\.dismiss) private var dismiss
    @Query(sort: \ReceiptCategory.name) private var categories: [ReceiptCategory]

    init(
        heading: String, form: TransactionForm, receiptText: String,
        onSave: @escaping (TransactionForm) throws -> Void
    ) {
        self.heading = heading
        self.receiptText = receiptText
        self.onSave = onSave
        self.initial = form
        _form = State(initialValue: form)
    }

    private var currencies: [String] {
        let common = Money.commonCurrencies
        return form.currency.isEmpty || common.contains(form.currency) ? common : common + [form.currency]
    }

    var body: some View {
        NavigationStack {
            Form {
                if !form.missing.isEmpty {
                    Section {
                        Label(
                            "Still needed: \(form.missing.map(\.rawValue).joined(separator: ", ")).",
                            systemImage: "exclamationmark.circle"
                        )
                        .foregroundStyle(.orange)
                    }
                }
                transactionSection
                amountsSection
                itemsSection
                Section("Optional Details") {
                    field("Payment", text: $form.paymentMethod, prompt: "Not set")
                    field("Receipt No.", text: $form.receiptNumber, prompt: "Not set")
                }
                Section("Title and Notes") {
                    TextField("Title (optional)", text: $form.title)
                    TextField("Notes", text: $form.notes, axis: .vertical)
                        .lineLimit(2...8)
                }
                if !receiptText.isEmpty {
                    Section {
                        DisclosureGroup("Receipt Text") {
                            Text(receiptText)
                                .font(.callout.monospaced())
                                .textSelection(.enabled)
                        }
                    }
                }
            }
            .navigationTitle(heading)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel") { dismiss() }
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button("Save", action: save)
                        .disabled(isSaving || !form.missing.isEmpty)
                }
            }
            .interactiveDismissDisabled(form != initial)
            .appAlert($alert)
        }
    }

    private var transactionSection: some View {
        Section("Transaction") {
            field("Merchant", text: $form.merchant, prompt: "Required")
            if form.date == nil {
                Button("Set Date") { form.date = .now }
            } else {
                DatePicker("Date", selection: binding(\.date), displayedComponents: .date)
            }
            if form.time == nil {
                Button("Add Time (optional)") { form.time = .now }
            } else {
                DatePicker("Time", selection: binding(\.time), displayedComponents: .hourAndMinute)
                Button("Remove Time", role: .destructive) { form.time = nil }
            }
            Picker("Category", selection: $form.categoryID) {
                Text("Choose").tag(UUID?.none)
                ForEach(categories) { category in
                    Text(category.name).tag(UUID?.some(category.id))
                }
            }
        }
    }

    private var amountsSection: some View {
        Section("Amounts") {
            Picker("Currency", selection: $form.currency) {
                Text("Choose").tag("")
                ForEach(currencies, id: \.self) { Text($0).tag($0) }
            }
            field("Total", text: $form.total, prompt: "Required", keyboard: .decimalPad)
            field("Subtotal", text: $form.subtotal, prompt: "Optional", keyboard: .decimalPad)
            field("VAT", text: $form.vat, prompt: "Optional", keyboard: .decimalPad)
        }
    }

    private var itemsSection: some View {
        Section {
            ForEach($form.items) { $item in
                VStack(alignment: .leading, spacing: 8) {
                    TextField("Item name", text: $item.name)
                    HStack(spacing: 12) {
                        itemField("Quantity", text: $item.quantity)
                        itemField("Unit price", text: $item.unitPrice)
                        itemField("Total price", text: $item.totalPrice)
                    }
                }
            }
            .onDelete { form.items.remove(atOffsets: $0) }
            Button("Add Item", systemImage: "plus") { form.items.append(TransactionForm.Item()) }
        } header: {
            Text("Line Items · \(ItemCount.label(form.itemCount))")
        } footer: {
            if !form.items.isEmpty {
                Text("Swipe an item to remove it.")
            }
        }
    }

    private func field(
        _ label: String, text: Binding<String>, prompt: String, keyboard: UIKeyboardType = .default
    ) -> some View {
        LabeledContent(label) {
            TextField(prompt, text: text)
                .keyboardType(keyboard)
                .multilineTextAlignment(.trailing)
                .autocorrectionDisabled()
                .accessibilityLabel(label)
        }
    }

    private func itemField(_ label: String, text: Binding<String>) -> some View {
        VStack(alignment: .leading, spacing: 2) {
            Text(label).font(.caption).foregroundStyle(.secondary)
            TextField("–", text: text)
                .keyboardType(.decimalPad)
                .monospacedDigit()
                .accessibilityLabel(label)
        }
    }

    /// Only used while the date is set.
    private func binding(_ path: WritableKeyPath<TransactionForm, Date?>) -> Binding<Date> {
        Binding(get: { form[keyPath: path] ?? .now }, set: { form[keyPath: path] = $0 })
    }

    private func save() {
        guard !isSaving else { return }
        isSaving = true
        do {
            try onSave(form)
            dismiss()
        } catch {
            isSaving = false
            alert = AppAlert(error, title: "Couldn't Save")
        }
    }
}
