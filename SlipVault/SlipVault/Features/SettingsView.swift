import SwiftData
import SwiftUI

struct SettingsView: View {
    @Environment(AppServices.self) private var services
    @Environment(AppLock.self) private var lock
    @Environment(\.openURL) private var openURL
    @Environment(\.scenePhase) private var scenePhase
    @Query private var receipts: [Receipt]

    @State private var storageUsed = ""
    @State private var cameraStatus = ""

    private var version: String {
        Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? ""
    }

    var body: some View {
        NavigationStack {
            Form {
                AccountSection()

                Section {
                    Toggle("Lock with \(lock.methodName)", isOn: Binding(
                        get: { lock.isEnabled },
                        set: { value in Task { await lock.setEnabled(value) } }
                    ))
                    if let message = lock.message {
                        Text(message).font(.footnote).foregroundStyle(.red)
                    }
                } header: {
                    Text("Security")
                } footer: {
                    Text("Asks when SlipVault opens or returns from the background. Your device passcode also works.")
                }

                Section("Organisation") {
                    NavigationLink("Categories") { CategoriesView() }
                }

                Section("Permissions") {
                    LabeledContent("Camera", value: cameraStatus)
                    Button("Open iOS Settings") {
                        if let url = URL(string: UIApplication.openSettingsURLString) {
                            openURL(url)
                        }
                    }
                }

                Section {
                    LabeledContent("Receipts", value: "\(receipts.count)")
                    LabeledContent("Storage Used", value: storageUsed)
                } header: {
                    Text("Storage")
                } footer: {
                    Text("Receipts are stored only on this device. They are part of your device backup, and deleting the app removes them.")
                }

                Section("About") {
                    LabeledContent("Version", value: version)
                    Text("No adverts, no tracking. Text is read on the device, and receipts are never uploaded.")
                }
            }
            .navigationTitle("Settings")
            .task(id: receipts.count) { await refresh() }
            .onAppear { cameraStatus = CameraPermission.statusDescription }
            .onChange(of: scenePhase) { _, _ in cameraStatus = CameraPermission.statusDescription }
        }
    }

    private func refresh() async {
        let files = services.files
        let bytes = await Task.detached { files.totalBytes() }.value
        storageUsed = ByteCountFormatter.string(fromByteCount: bytes, countStyle: .file)
    }
}

struct CategoriesView: View {
    @Environment(AppServices.self) private var services
    @Query(sort: \ReceiptCategory.name) private var categories: [ReceiptCategory]

    @State private var name = ""
    @State private var isAdding = false
    @State private var renaming: ReceiptCategory?
    @State private var deleting: ReceiptCategory?
    @State private var alert: AppAlert?

    var body: some View {
        List {
            ForEach(categories) { category in
                Button {
                    name = category.name
                    renaming = category
                } label: {
                    LabeledContent(category.name, value: "\(category.receipts.count)")
                }
                .foregroundStyle(.primary)
                .accessibilityHint("Renames the category")
                .swipeActions(allowsFullSwipe: false) {
                    Button("Delete", systemImage: "trash") { deleting = category }
                        .tint(.red)
                }
            }
        }
        .overlay {
            if categories.isEmpty {
                ContentUnavailableView("No Categories", systemImage: "folder")
            }
        }
        .navigationTitle("Categories")
        .toolbar {
            Button("Add Category", systemImage: "plus") {
                name = ""
                isAdding = true
            }
        }
        .alert("New Category", isPresented: $isAdding) {
            TextField("Name", text: $name)
            Button("Add") {
                perform { try services.library.addCategory(named: name) }
            }
            Button("Cancel", role: .cancel) {}
        }
        .alert(
            "Rename Category",
            isPresented: Binding(get: { renaming != nil }, set: { if !$0 { renaming = nil } }),
            presenting: renaming
        ) { category in
            TextField("Name", text: $name)
            Button("Save") {
                perform { try services.library.rename(category, to: name) }
            }
            Button("Cancel", role: .cancel) {}
        }
        .alert(
            "Delete Category?",
            isPresented: Binding(get: { deleting != nil }, set: { if !$0 { deleting = nil } }),
            presenting: deleting
        ) { category in
            Button("Delete", role: .destructive) {
                perform { try services.library.delete(category) }
            }
            Button("Cancel", role: .cancel) {}
        } message: { _ in
            Text("Its receipts are kept without a category.")
        }
        .appAlert($alert)
    }

    private func perform(_ change: () throws -> Void) {
        do {
            try change()
        } catch {
            // Shown after the alert that asked has closed.
            let failure = AppAlert(error, title: "Couldn't Save")
            Task {
                try? await Task.sleep(for: .milliseconds(400))
                alert = failure
            }
        }
    }
}
