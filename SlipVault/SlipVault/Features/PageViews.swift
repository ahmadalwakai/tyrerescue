import PDFKit
import QuickLook
import SwiftUI

enum PageImage {
    static func load(url: URL, kind: PageKind, maxPixel: CGFloat) -> UIImage? {
        switch kind {
        case .image:
            ImageProcessor.downsampled(url: url, maxPixel: maxPixel)
        case .pdf:
            PDFDocument(url: url)?.page(at: 0)?
                .thumbnail(of: CGSize(width: maxPixel, height: maxPixel), for: .cropBox)
        }
    }
}

/// An image from a receipt file, loaded off the main thread.
struct FileImage: View {
    let url: URL
    let kind: PageKind
    let maxPixel: CGFloat
    var contentMode = ContentMode.fit

    @State var image: UIImage?
    @State var didFail = false

    var body: some View {
        Group {
            if let image {
                Image(uiImage: image)
                    .resizable()
                    .aspectRatio(contentMode: contentMode)
            } else if didFail {
                Image(systemName: "questionmark.square.dashed")
                    .foregroundStyle(.secondary)
                    .accessibilityLabel("File missing")
            } else {
                ProgressView()
            }
        }
        .task(id: url) {
            let source = url
            let pageKind = kind
            let limit = maxPixel
            let loaded = await Task.detached(priority: .userInitiated) {
                PageImage.load(url: source, kind: pageKind, maxPixel: limit)
            }.value
            image = loaded
            didFail = loaded == nil
        }
    }
}

struct PDFKitView: UIViewRepresentable {
    let url: URL

    func makeUIView(context: Context) -> PDFView {
        let view = PDFView()
        view.autoScales = true
        view.displayMode = .singlePageContinuous
        view.document = PDFDocument(url: url)
        return view
    }

    func updateUIView(_ view: PDFView, context: Context) {
        if view.document?.documentURL != url {
            view.document = PDFDocument(url: url)
        }
    }
}

/// The stored pages of a receipt, with the original always one tap away.
struct ReceiptPagesView: View {
    let receipt: Receipt
    @Binding var showsOriginal: Bool

    @Environment(AppServices.self) var services
    @State var selection = 0
    @State var preview: URL?

    private var pages: [ReceiptPage] { receipt.orderedPages }

    private func url(_ page: ReceiptPage) -> URL {
        let file = showsOriginal ? page.originalFile : page.enhancedFile ?? page.originalFile
        return services.files.url(for: receipt.id, file: file)
    }

    var body: some View {
        VStack(spacing: 8) {
            if let first = pages.first, first.kind == .pdf {
                PDFKitView(url: url(first))
                    .accessibilityLabel("PDF document")
            } else {
                TabView(selection: $selection) {
                    ForEach(Array(pages.enumerated()), id: \.offset) { index, page in
                        FileImage(url: url(page), kind: page.kind, maxPixel: 2000)
                            .padding(.bottom, pages.count > 1 ? 40 : 0)
                            .accessibilityLabel("Page \(index + 1) of \(pages.count)")
                            .tag(index)
                    }
                }
                .tabViewStyle(.page(indexDisplayMode: pages.count > 1 ? .always : .never))
                .indexViewStyle(.page(backgroundDisplayMode: .always))
            }

            HStack {
                if pages.contains(where: { $0.enhancedFile != nil }) {
                    Picker("Version", selection: $showsOriginal) {
                        Text("Enhanced").tag(false)
                        Text("Original").tag(true)
                    }
                    .pickerStyle(.segmented)
                    .frame(maxWidth: 260)
                }
                Spacer()
                Button {
                    if pages.indices.contains(selection) {
                        preview = url(pages[selection])
                    }
                } label: {
                    Label("Full Screen", systemImage: "arrow.up.left.and.arrow.down.right")
                }
            }
            .padding(.horizontal)
        }
        .quickLookPreview($preview)
    }
}
