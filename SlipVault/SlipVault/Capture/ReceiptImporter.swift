import CryptoKit
import ImageIO
import PDFKit
import UIKit
import UniformTypeIdentifiers

enum ImportError: LocalizedError, Equatable {
    case unsupportedFormat
    case unreadableImage
    case unreadablePDF
    case passwordProtectedPDF
    case emptyPDF
    case tooManyPages
    case fileTooLarge
    case cannotReadFile

    var errorDescription: String? {
        switch self {
        case .unsupportedFormat: "This file type isn't supported. Choose a PDF or an image."
        case .unreadableImage: "The image couldn't be read. It may be damaged."
        case .unreadablePDF: "The PDF couldn't be read. It may be damaged."
        case .passwordProtectedPDF: "This PDF is password-protected. Remove the password and import it again."
        case .emptyPDF: "This PDF has no pages."
        case .tooManyPages: "A receipt can have up to \(ReceiptImporter.maxPages) pages."
        case .fileTooLarge: "The file is larger than 40 MB."
        case .cannotReadFile: "The file couldn't be opened. Make sure it is downloaded to this device."
        }
    }
}

/// Turns scans, photos and files into drafts. It reads and processes only;
/// nothing is stored until the library saves the draft.
enum ReceiptImporter {
    static let maxPages = 50
    static let maxFileBytes = 40 * 1024 * 1024

    /// Pages from the document camera. There is no page limit here: the camera
    /// does not enforce one, and refusing a finished scan would lose it.
    static func draft(scannedPages: [UIImage]) throws -> ReceiptDraft {
        guard !scannedPages.isEmpty else { throw LibraryError.noPages }
        let pages = try scannedPages.map { image -> DraftPage in
            guard let original = image.jpegData(compressionQuality: 0.92) else { throw ImportError.unreadableImage }
            return DraftPage(
                kind: .image,
                originalData: original,
                originalExtension: "jpg",
                enhancedData: ImageProcessor.enhancedJPEG(from: original, correctPerspective: false)
            )
        }
        return ReceiptDraft(pages: pages, contentHash: contentHash(pages.map(\.originalData)))
    }

    /// Photos picked together become the pages of one receipt.
    static func draft(images: [Data]) throws -> ReceiptDraft {
        guard !images.isEmpty else { throw LibraryError.noPages }
        guard images.count <= maxPages else { throw ImportError.tooManyPages }
        let pages = try images.map { data -> DraftPage in
            guard data.count <= maxFileBytes else { throw ImportError.fileTooLarge }
            guard let fileExtension = imageExtension(of: data) else { throw ImportError.unsupportedFormat }
            guard let enhanced = ImageProcessor.enhancedJPEG(from: data, correctPerspective: true) else {
                throw ImportError.unreadableImage
            }
            return DraftPage(kind: .image, originalData: data, originalExtension: fileExtension, enhancedData: enhanced)
        }
        return ReceiptDraft(pages: pages, contentHash: contentHash(images))
    }

    static func draft(pdf data: Data) throws -> ReceiptDraft {
        guard data.count <= maxFileBytes else { throw ImportError.fileTooLarge }
        guard let document = PDFDocument(data: data) else { throw ImportError.unreadablePDF }
        guard !document.isLocked else { throw ImportError.passwordProtectedPDF }
        guard document.pageCount > 0 else { throw ImportError.emptyPDF }
        guard document.pageCount <= maxPages else { throw ImportError.tooManyPages }
        let page = DraftPage(kind: .pdf, originalData: data, originalExtension: "pdf", enhancedData: nil)
        return ReceiptDraft(pages: [page], contentHash: contentHash([data]))
    }

    /// A file chosen in the Files app. Its content decides the type, not its name.
    static func draft(fileAt url: URL) throws -> ReceiptDraft {
        let isScoped = url.startAccessingSecurityScopedResource()
        defer { if isScoped { url.stopAccessingSecurityScopedResource() } }

        let size = (try? url.resourceValues(forKeys: [.fileSizeKey]).fileSize) ?? 0
        guard size <= maxFileBytes else { throw ImportError.fileTooLarge }
        let data: Data
        do {
            data = try Data(contentsOf: url)
        } catch {
            throw ImportError.cannotReadFile
        }
        if looksLikePDF(data) { return try draft(pdf: data) }
        if imageExtension(of: data) != nil { return try draft(images: [data]) }
        if url.pathExtension.lowercased() == "pdf" { throw ImportError.unreadablePDF }
        throw ImportError.unsupportedFormat
    }

    static func looksLikePDF(_ data: Data) -> Bool {
        data.prefix(1024).range(of: Data("%PDF-".utf8)) != nil
    }

    /// The file extension for readable image data, or nil for anything else.
    static func imageExtension(of data: Data) -> String? {
        guard let source = CGImageSourceCreateWithData(data as CFData, nil),
              let identifier = CGImageSourceGetType(source) as String?,
              let type = UTType(identifier), type.conforms(to: .image),
              CGImageSourceCreateImageAtIndex(source, 0, nil) != nil
        else { return nil }
        return type.preferredFilenameExtension ?? "img"
    }

    static func contentHash(_ files: [Data]) -> String {
        var hasher = SHA256()
        for data in files {
            hasher.update(data: data)
        }
        return hasher.finalize().map { String(format: "%02x", $0) }.joined()
    }
}
