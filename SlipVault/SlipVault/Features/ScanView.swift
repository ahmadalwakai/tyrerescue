import PhotosUI
import SwiftUI
import UniformTypeIdentifiers
import VisionKit

struct ScanView: View {
    @Environment(CaptureCoordinator.self) private var capture
    @Environment(\.openURL) private var openURL

    @State private var isScannerPresented = false
    @State private var isImporterPresented = false
    @State private var isCameraDenied = false
    @State private var photoItems: [PhotosPickerItem] = []
    @State private var alert: AppAlert?

    private var isScannerSupported: Bool { VNDocumentCameraViewController.isSupported }

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(spacing: 16) {
                    Button(action: startScan) {
                        ActionCard(
                            title: "Scan Document",
                            subtitle: isScannerSupported
                                ? "Use the camera. Add as many pages as you need."
                                : "Scanning isn't available on this device. Import a photo or PDF instead.",
                            systemImage: "doc.viewfinder"
                        )
                    }
                    .disabled(!isScannerSupported)
                    .accessibilityIdentifier("scanDocument")

                    PhotosPicker(selection: $photoItems, maxSelectionCount: 10, matching: .images) {
                        ActionCard(
                            title: "Import Photos",
                            subtitle: "Photos chosen together become the pages of one receipt.",
                            systemImage: "photo.on.rectangle"
                        )
                    }

                    Button {
                        isImporterPresented = true
                    } label: {
                        ActionCard(
                            title: "Import PDF or File",
                            subtitle: "Choose a PDF or an image from Files.",
                            systemImage: "folder"
                        )
                    }
                }
                .buttonStyle(.plain)
                .padding()
                .frame(maxWidth: 640)
                .frame(maxWidth: .infinity)
            }
            .disabled(capture.isWorking)
            .navigationTitle("Scan")
        }
        .fullScreenCover(isPresented: $isScannerPresented) {
            DocumentScannerView(
                onFinish: { pages in
                    isScannerPresented = false
                    save(scannedPages: pages)
                },
                onCancel: { isScannerPresented = false },
                onError: { error in
                    isScannerPresented = false
                    alert = AppAlert(error, title: "Scanning Failed")
                }
            )
            .ignoresSafeArea()
        }
        .fileImporter(isPresented: $isImporterPresented, allowedContentTypes: [.pdf, .image]) { result in
            switch result {
            case .success(let url):
                save(fileAt: url)
            case .failure(let error):
                alert = AppAlert(error, title: "Import Failed")
            }
        }
        .onChange(of: photoItems) { _, items in
            save(photos: items)
        }
        .alert("Camera Access Is Off", isPresented: $isCameraDenied) {
            Button("Open Settings") {
                if let url = URL(string: UIApplication.openSettingsURLString) {
                    openURL(url)
                }
            }
            Button("Cancel", role: .cancel) {}
        } message: {
            Text("Allow camera access in Settings to scan receipts. You can still import photos and PDFs.")
        }
        .appAlert($alert)
    }

    private func startScan() {
        guard !capture.isWorking, !isScannerPresented else { return }
        Task {
            if await CameraPermission.request() {
                isScannerPresented = true
            } else {
                isCameraDenied = true
            }
        }
    }

    private func save(scannedPages pages: [UIImage]) {
        Task {
            await capture.run(keepOnFailure: true) {
                try await Task.detached(priority: .userInitiated) {
                    try ReceiptImporter.draft(scannedPages: pages)
                }.value
            }
        }
    }

    private func save(photos items: [PhotosPickerItem]) {
        guard !items.isEmpty else { return }
        photoItems = []
        Task {
            await capture.run {
                var images: [Data] = []
                for item in items {
                    guard let data = try await item.loadTransferable(type: Data.self) else {
                        throw ImportError.cannotReadFile
                    }
                    images.append(data)
                }
                let loaded = images
                return try await Task.detached(priority: .userInitiated) {
                    try ReceiptImporter.draft(images: loaded)
                }.value
            }
        }
    }

    private func save(fileAt url: URL) {
        Task {
            await capture.run {
                try await Task.detached(priority: .userInitiated) {
                    try ReceiptImporter.draft(fileAt: url)
                }.value
            }
        }
    }
}

private struct ActionCard: View {
    let title: String
    let subtitle: String
    let systemImage: String

    var body: some View {
        HStack(spacing: 16) {
            Image(systemName: systemImage)
                .font(.title)
                .foregroundStyle(.tint)
                .frame(minWidth: 44)
                .accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 4) {
                Text(title).font(.headline)
                Text(subtitle)
                    .font(.subheadline)
                    .foregroundStyle(.secondary)
                    .multilineTextAlignment(.leading)
            }
            Spacer(minLength: 0)
        }
        .padding()
        .background(.quaternary.opacity(0.5), in: RoundedRectangle(cornerRadius: 16))
        .contentShape(Rectangle())
        .accessibilityElement(children: .combine)
    }
}
