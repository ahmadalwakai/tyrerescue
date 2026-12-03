import SwiftUI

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
