import PDFKit
import UIKit
import Vision

struct OCRPage: Sendable {
    let kind: PageKind
    let url: URL
}

/// One piece of text Vision found. The box is normalised, origin bottom-left.
struct TextFragment {
    let text: String
    let box: CGRect
}

enum TextLayout {
    /// Reading order: rows from top to bottom, each from left to right. Vision
    /// reports an item and its price separately; this keeps them on one line.
    /// Text is only arranged, never changed.
    static func text(from fragments: [TextFragment]) -> String {
        var rows: [[TextFragment]] = []
        for fragment in fragments.sorted(by: { $0.box.midY > $1.box.midY }) {
            if let anchor = rows.last?.first,
               abs(anchor.box.midY - fragment.box.midY) < min(anchor.box.height, fragment.box.height) / 2 {
                rows[rows.count - 1].append(fragment)
            } else {
                rows.append([fragment])
            }
        }
        return rows
            .map { row in row.sorted { $0.box.minX < $1.box.minX }.map(\.text).joined(separator: " ") }
            .joined(separator: "\n")
    }
}

/// On-device English text recognition.
enum TextRecognizer {
    static func recognize(pages: [OCRPage]) throws -> String {
        let texts = try pages.map { page -> String in
            switch page.kind {
            case .image:
                guard let image = ImageProcessor.downsampled(url: page.url, maxPixel: 4000)?.cgImage else {
                    throw ImportError.unreadableImage
                }
                return try recognize(image: image)
            case .pdf:
                return try recognize(pdfAt: page.url)
            }
        }
        return texts.filter { !$0.isEmpty }.joined(separator: "\n\n")
    }

    static func recognize(image: CGImage) throws -> String {
        let request = VNRecognizeTextRequest()
        request.recognitionLevel = .accurate
        request.recognitionLanguages = ["en-GB", "en-US"]
        // Language correction rewrites unlikely words. A receipt must read as printed.
        request.usesLanguageCorrection = false
        try VNImageRequestHandler(cgImage: image, options: [:]).perform([request])
        let fragments: [TextFragment] = (request.results ?? []).compactMap { observation in
            observation.topCandidates(1).first.map {
                TextFragment(text: $0.string, box: observation.boundingBox)
            }
        }
        return TextLayout.text(from: fragments)
    }

    /// Uses the PDF's own text where it has some, and recognises scanned pages.
    static func recognize(pdfAt url: URL) throws -> String {
        guard let document = PDFDocument(url: url) else { throw ImportError.unreadablePDF }
        var texts: [String] = []
        for index in 0..<min(document.pageCount, ReceiptImporter.maxPages) {
            try autoreleasepool {
                guard let page = document.page(at: index) else { return }
                let embedded = page.string?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
                if !embedded.isEmpty {
                    texts.append(embedded)
                } else if let image = page.thumbnail(of: CGSize(width: 3000, height: 3000), for: .cropBox).cgImage {
                    texts.append(try recognize(image: image))
                }
            }
        }
        return texts.filter { !$0.isEmpty }.joined(separator: "\n\n")
    }
}
