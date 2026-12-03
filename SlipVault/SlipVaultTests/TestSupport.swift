import SwiftData
import UIKit
import XCTest
@testable import SlipVault

/// A real library on disk in a throwaway folder.
@MainActor
struct Harness {
    let locations: StorageLocations
    let container: ModelContainer
    let files: ReceiptFileStore
    let library: ReceiptLibrary

    init(root: URL = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)) throws {
        locations = StorageLocations(root: root)
        try locations.prepare()
        container = try PersistenceController.makeContainer(storeURL: locations.storeURL)
        files = ReceiptFileStore(locations: locations)
        library = ReceiptLibrary(context: container.mainContext, files: files)
    }

    func contents(of directory: URL) -> [String] {
        (try? FileManager.default.contentsOfDirectory(atPath: directory.path)) ?? []
    }
}

enum Fixtures {
    static func imageData(lines: [String] = ["RECEIPT"]) -> Data {
        let size = CGSize(width: 800, height: 1000)
        let format = UIGraphicsImageRendererFormat()
        format.scale = 1
        return UIGraphicsImageRenderer(size: size, format: format).jpegData(withCompressionQuality: 0.95) { context in
            UIColor.white.setFill()
            context.fill(CGRect(origin: .zero, size: size))
            for (index, line) in lines.enumerated() {
                (line as NSString).draw(
                    at: CGPoint(x: 60, y: 80 + index * 110),
                    withAttributes: [
                        .font: UIFont.monospacedSystemFont(ofSize: 56, weight: .semibold),
                        .foregroundColor: UIColor.black
                    ]
                )
            }
        }
    }

    static func pdfData(pages: Int = 1, text: String = "Invoice 42", password: String? = nil) -> Data {
        let format = UIGraphicsPDFRendererFormat()
        if let password {
            format.documentInfo = [
                kCGPDFContextUserPassword as String: password,
                kCGPDFContextOwnerPassword as String: password
            ]
        }
        let bounds = CGRect(x: 0, y: 0, width: 300, height: 400)
        return UIGraphicsPDFRenderer(bounds: bounds, format: format).pdfData { context in
            for _ in 0..<pages {
                context.beginPage()
                (text as NSString).draw(
                    at: CGPoint(x: 20, y: 20), withAttributes: [.font: UIFont.systemFont(ofSize: 18)]
                )
            }
        }
    }

    static func draft(hash: String = UUID().uuidString) -> ReceiptDraft {
        ReceiptDraft(
            pages: [DraftPage(kind: .image, originalData: imageData(), originalExtension: "jpg", enhancedData: imageData())],
            contentHash: hash
        )
    }

    static func temporaryFile(named name: String, data: Data) throws -> URL {
        let folder = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        let url = folder.appendingPathComponent(name)
        try data.write(to: url)
        return url
    }
}
