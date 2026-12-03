import UIKit

enum ExportError: LocalizedError, Equatable {
    case nothingToExport
    case missingFile
    case cannotPrint

    var errorDescription: String? {
        switch self {
        case .nothingToExport: "This receipt has no pages to export."
        case .missingFile: "A file of this receipt is missing."
        case .cannotPrint: "This document can't be printed."
        }
    }
}

/// What an export needs, copied out of the model so it can run off the main thread.
struct ExportJob: Sendable {
    var name: String
    var isPDF: Bool
    var files: [URL]

    init(name: String, isPDF: Bool, files: [URL]) {
        self.name = name
        self.isPDF = isPDF
        self.files = files
    }

    @MainActor
    init(receipt: Receipt, files store: ReceiptFileStore, useOriginals: Bool) {
        let day = receipt.date.formatted(Date.ISO8601FormatStyle(timeZone: .current).year().month().day())
        name = ReceiptExporter.safeFileName("\(receipt.displayTitle) \(day)")
        isPDF = receipt.isPDF
        files = receipt.orderedPages.map { page in
            let file = useOriginals ? page.originalFile : page.enhancedFile ?? page.originalFile
            return store.url(for: receipt.id, file: file)
        }
    }
}

/// Builds shareable copies in a temporary folder. Stored files are never handed out.
enum ReceiptExporter {
    private static var directory: URL {
        FileManager.default.temporaryDirectory.appendingPathComponent("Exports", isDirectory: true)
    }

    private static func makeFolder() throws -> URL {
        let folder = directory.appendingPathComponent(UUID().uuidString, isDirectory: true)
        try FileManager.default.createDirectory(
            at: folder, withIntermediateDirectories: true,
            attributes: [.protectionKey: FileProtectionType.completeUntilFirstUserAuthentication]
        )
        return folder
    }

    static func clearExports() {
        try? FileManager.default.removeItem(at: directory)
    }

    static func safeFileName(_ name: String) -> String {
        let forbidden = CharacterSet(charactersIn: "/\\:*?\"<>|").union(.controlCharacters).union(.newlines)
        let cleaned = name.components(separatedBy: forbidden).joined(separator: " ")
            .trimmingCharacters(in: .whitespaces.union(CharacterSet(charactersIn: ".")))
        return cleaned.isEmpty ? "Receipt" : String(cleaned.prefix(60))
    }

    /// An imported PDF is copied as it is; images become one page each.
    static func pdf(for job: ExportJob) throws -> URL {
        guard let first = job.files.first else { throw ExportError.nothingToExport }
        try requireFiles(job)
        let destination = try makeFolder().appendingPathComponent("\(job.name).pdf")
        if job.isPDF {
            try FileManager.default.copyItem(at: first, to: destination)
            return destination
        }

        var failed = false
        // A4 in points. A landscape image gets a landscape page.
        let portrait = CGRect(x: 0, y: 0, width: 595, height: 842)
        let landscape = CGRect(x: 0, y: 0, width: 842, height: 595)
        try UIGraphicsPDFRenderer(bounds: portrait).writePDF(to: destination) { context in
            for file in job.files {
                autoreleasepool {
                    guard let image = ImageProcessor.downsampled(url: file, maxPixel: 2480) else {
                        failed = true
                        return
                    }
                    let page = image.size.width > image.size.height ? landscape : portrait
                    context.beginPage(withBounds: page, pageInfo: [:])
                    let area = page.insetBy(dx: 24, dy: 24)
                    let scale = min(area.width / image.size.width, area.height / image.size.height)
                    let size = CGSize(width: image.size.width * scale, height: image.size.height * scale)
                    image.draw(in: CGRect(
                        x: page.midX - size.width / 2, y: page.midY - size.height / 2,
                        width: size.width, height: size.height
                    ))
                }
            }
        }
        guard !failed else { throw ExportError.missingFile }
        return destination
    }

    static func images(for job: ExportJob) throws -> [URL] {
        guard !job.isPDF, !job.files.isEmpty else { throw ExportError.nothingToExport }
        try requireFiles(job)
        let folder = try makeFolder()
        return try job.files.enumerated().map { index, file -> URL in
            let destination = folder.appendingPathComponent("\(job.name) \(index + 1).\(file.pathExtension)")
            try FileManager.default.copyItem(at: file, to: destination)
            return destination
        }
    }

    private static func requireFiles(_ job: ExportJob) throws {
        guard job.files.allSatisfy({ FileManager.default.fileExists(atPath: $0.path) }) else {
            throw ExportError.missingFile
        }
    }
}
