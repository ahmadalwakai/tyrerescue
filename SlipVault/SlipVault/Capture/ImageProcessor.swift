import CoreImage
import ImageIO
import UIKit
import Vision

/// Core Image processing. It never changes the original file: the result is
/// stored beside it.
enum ImageProcessor {
    private static let context = CIContext()
    private static let maxDimension: CGFloat = 3000

    /// A cleaned-up JPEG copy, or nil when the data is not a readable image.
    /// `correctPerspective` finds the paper's edges and straightens it; scans from
    /// the document camera arrive already straightened.
    static func enhancedJPEG(from data: Data, correctPerspective: Bool) -> Data? {
        autoreleasepool { () -> Data? in
            guard var image = CIImage(data: data, options: [.applyOrientationProperty: true]) else { return nil }
            let longest = max(image.extent.width, image.extent.height)
            if longest > maxDimension {
                image = image.applyingFilter(
                    "CILanczosScaleTransform", parameters: [kCIInputScaleKey: maxDimension / longest]
                )
            }
            if correctPerspective, let corrected = perspectiveCorrected(image) {
                image = corrected
            }
            let enhanced = image.applyingFilter("CIDocumentEnhancer", parameters: ["inputAmount": 1.0])
            let output = enhanced.extent.isEmpty ? image : enhanced
            guard let rendered = context.createCGImage(output, from: image.extent) else { return nil }
            return UIImage(cgImage: rendered).jpegData(compressionQuality: 0.85)
        }
    }

    /// Straightens the document in a photo, only when its four edges are clear.
    private static func perspectiveCorrected(_ image: CIImage) -> CIImage? {
        let request = VNDetectRectanglesRequest()
        request.minimumConfidence = 0.8
        request.minimumAspectRatio = 0.2
        request.maximumAspectRatio = 1.0
        request.minimumSize = 0.4
        request.maximumObservations = 1
        let handler = VNImageRequestHandler(ciImage: image, options: [:])
        guard (try? handler.perform([request])) != nil, let box = request.results?.first else { return nil }

        let extent = image.extent
        func vector(_ point: CGPoint) -> CIVector {
            CIVector(x: extent.minX + point.x * extent.width, y: extent.minY + point.y * extent.height)
        }
        return image.applyingFilter("CIPerspectiveCorrection", parameters: [
            "inputTopLeft": vector(box.topLeft),
            "inputTopRight": vector(box.topRight),
            "inputBottomLeft": vector(box.bottomLeft),
            "inputBottomRight": vector(box.bottomRight)
        ])
    }

    /// Loads an image no larger than `maxPixel`, with its orientation applied,
    /// without decoding the full-size picture into memory.
    static func downsampled(url: URL, maxPixel: CGFloat) -> UIImage? {
        let sourceOptions = [kCGImageSourceShouldCache: false] as CFDictionary
        guard let source = CGImageSourceCreateWithURL(url as CFURL, sourceOptions) else { return nil }
        let options = [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceShouldCacheImmediately: true,
            kCGImageSourceThumbnailMaxPixelSize: maxPixel
        ] as [CFString: Any] as CFDictionary
        guard let image = CGImageSourceCreateThumbnailAtIndex(source, 0, options) else { return nil }
        return UIImage(cgImage: image)
    }
}
