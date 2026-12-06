import ExpoModulesCore
import Foundation
import ImageIO
import Vision

public final class StockTyreScannerModule: Module {
  private let scanQueue = DispatchQueue(label: "uk.tyrerescue.stock.tyre-scanner", qos: .userInitiated, attributes: .concurrent)
  private let scanLock = NSLock()
  private var scanning = false

  public func definition() -> ModuleDefinition {
    Name("StockTyreScanner")

    AsyncFunction("recognizeText") { (imageUri: String, promise: Promise) in
      self.scanLock.lock()
      let alreadyScanning = self.scanning
      if !alreadyScanning { self.scanning = true }
      self.scanLock.unlock()
      guard !alreadyScanning else {
        promise.reject("ERR_TYRE_SCAN_BUSY", "A photo is still being read. Please wait and try again.")
        return
      }
      defer {
        self.scanLock.lock()
        self.scanning = false
        self.scanLock.unlock()
      }

      guard let url = URL(string: imageUri), url.isFileURL,
        url.host == nil || url.host == "" || url.host == "localhost" else {
        promise.reject("ERR_TYRE_SCAN_URI", "The camera photo is unavailable. Take another photo or enter the size manually.")
        return
      }

      autoreleasepool {
        // Apply the camera orientation and downsample before decoding the full photo.
        guard let source = CGImageSourceCreateWithURL(url as CFURL, [kCGImageSourceShouldCache: false] as CFDictionary),
          let image = CGImageSourceCreateThumbnailAtIndex(source, 0, [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceThumbnailMaxPixelSize: 2560,
            kCGImageSourceShouldCacheImmediately: true
          ] as CFDictionary) else {
          promise.reject("ERR_TYRE_SCAN_IMAGE", "This photo could not be opened. Take another photo or enter the size manually.")
          return
        }

        do {
          var observations = try Self.readLines(in: image, orientation: .up)
          var otherReading: [VNRecognizedTextObservation] = []
          var readFlipped = false
          // The size on the lower half of a sidewall is upside down in the photo.
          // Read the photo rotated only when the upright reading has nothing size-like.
          // The upright lines are kept as runner-up readings, since look-alike letters
          // ("2O5/55 R16") can hide a size the app still corrects.
          if !Self.hasSizeLikeText(observations) {
            let flipped = try Self.readLines(in: image, orientation: .down)
            if Self.hasSizeLikeText(flipped) {
              otherReading = observations
              observations = flipped
              readFlipped = true
            }
          }
          // The best reading of every line, plus up to two runner-up readings per line.
          // Moulded sidewall digits are often misread, and the runner-up is frequently right.
          let text = observations
            .compactMap { $0.topCandidates(1).first?.string }
            .joined(separator: "\n")
          let alternatives = observations
            .flatMap { observation -> [String] in
              observation.topCandidates(3).dropFirst().map { candidate in candidate.string }
            }
          let otherLines = otherReading
            .flatMap { observation -> [String] in
              observation.topCandidates(3).map { candidate in candidate.string }
            }
          let alternativeText = (alternatives + otherLines).joined(separator: "\n")
          let result: [String: Any] = [
            "text": String(text.prefix(12000)),
            "alternatives": String(alternativeText.prefix(12000)),
            "flipped": readFlipped
          ]
          promise.resolve(result)
        } catch {
          promise.reject("ERR_TYRE_SCAN_FAILED", "The photo could not be read. Try a clearer photo or enter the size manually.")
        }
      }
    }.runOnQueue(scanQueue)
  }

  private static func readLines(in image: CGImage, orientation: CGImagePropertyOrientation) throws -> [VNRecognizedTextObservation] {
    let request = VNRecognizeTextRequest()
    request.recognitionLevel = .accurate
    request.recognitionLanguages = ["en-US"]
    request.usesLanguageCorrection = false
    request.minimumTextHeight = 0.008
    try VNImageRequestHandler(cgImage: image, orientation: orientation).perform([request])
    return Array((request.results ?? []).prefix(100))
  }

  // Width/profile ("205/55", not a load pair like "107/105") or width + construction ("205 R16", "195R14C").
  // Look-alike letters count as digits, matching the app's own correction ("2O5/55 RI6"),
  // so an upright size the app can still read never triggers the upside-down pass.
  private static let sizeLikePattern = #"[0-9OQDILSB|]{3}\s*/\s*[0-9OQDILSB|]{2}(?![0-9])|[0-9OQDILSB|]{3}\s*Z?R\s*[0-9OQDILSB|]{2}"#

  private static func hasSizeLikeText(_ observations: [VNRecognizedTextObservation]) -> Bool {
    observations.contains { observation in
      guard let line = observation.topCandidates(1).first?.string,
        let match = line.range(of: sizeLikePattern, options: [.regularExpression, .caseInsensitive]) else { return false }
      // Letters alone ("SOLID ROSS") are not a size: the match needs a real digit.
      return line[match].contains { character in character.isNumber }
    }
  }
}
