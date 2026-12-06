import Foundation

/// Optional offline audio: per-ayah MP3s saved under Caches/audio/<reciter>/.
enum AudioDownloads {
    private static var root: URL {
        let base = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask)[0]
        return base.appendingPathComponent("audio", isDirectory: true)
    }

    static func localURL(reciter: Reciter, ref: AyahRef) -> URL {
        root.appendingPathComponent(reciter.id, isDirectory: true)
            .appendingPathComponent(String(format: "%03d%03d.mp3", ref.surah, ref.ayah))
    }

    static func isSurahDownloaded(_ surah: Surah, reciter: Reciter) -> Bool {
        surah.ayahs.allSatisfy { FileManager.default.fileExists(atPath: localURL(reciter: reciter, ref: $0.ref).path) }
    }

    /// Downloads every ayah of a surah. `progress` is called on the main actor.
    static func downloadSurah(_ surah: Surah,
                              reciter: Reciter,
                              progress: @MainActor @escaping (Double) -> Void) async {
        let dir = root.appendingPathComponent(reciter.id, isDirectory: true)
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        let total = surah.ayahs.count
        var done = 0
        for ayah in surah.ayahs {
            let dest = localURL(reciter: reciter, ref: ayah.ref)
            if !FileManager.default.fileExists(atPath: dest.path),
               let remote = Reciters.downloadURL(reciter: reciter, ayah: ayah) {
                if let (tmp, _) = try? await URLSession.shared.download(from: remote) {
                    try? FileManager.default.moveItem(at: tmp, to: dest)
                }
            }
            done += 1
            let fraction = Double(done) / Double(total)
            await MainActor.run { progress(fraction) }
        }
    }

    static func removeSurah(_ surah: Surah, reciter: Reciter) {
        for ayah in surah.ayahs {
            try? FileManager.default.removeItem(at: localURL(reciter: reciter, ref: ayah.ref))
        }
    }
}
