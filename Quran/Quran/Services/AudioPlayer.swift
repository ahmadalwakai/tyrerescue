import AVFoundation
import MediaPlayer
import Observation
import UIKit

/// Streams ayah-by-ayah recitation with a single AVPlayer, advances through a
/// surah when continuous play is on, supports repeat-one, wires up the lock-screen
/// / Control Center transport, and falls back across audio sources per ayah.
///
/// All state is main-actor isolated; AVFoundation and MediaPlayer callbacks hop
/// back to the main actor before touching anything here.
@Observable
@MainActor
final class AudioPlayer {
    // Observed by the UI.
    private(set) var current: AyahRef?
    private(set) var isPlaying = false
    private(set) var isLoading = false
    var repeatOne = false
    var lastError: String?

    @ObservationIgnored weak var settings: AppSettings?

    @ObservationIgnored private let player = AVPlayer()
    @ObservationIgnored private let nowPlaying = MPNowPlayingInfoCenter.default()

    @ObservationIgnored private var queue: [Ayah] = []
    @ObservationIgnored private var index = 0
    @ObservationIgnored private var candidates: [URL] = []
    @ObservationIgnored private var candidateIndex = 0

    @ObservationIgnored private var statusObservation: NSKeyValueObservation?
    @ObservationIgnored private var endObserver: NSObjectProtocol?
    @ObservationIgnored private var interruptionObserver: NSObjectProtocol?
    @ObservationIgnored private var routeObserver: NSObjectProtocol?

    private var reciter: Reciter { settings?.reciter ?? Reciters.default }
    private var rate: Float { Float(settings?.playbackRate ?? 1.0) }

    init() {
        player.automaticallyWaitsToMinimizeStalling = true
        configureRemoteCommands()
        observeSession()
    }

    // MARK: - Public transport

    /// Begins a surah at `ayah`, building a queue that continuous play can walk.
    func play(surah: Surah, from ayah: Ayah) {
        queue = surah.ayahs
        index = surah.ayahs.firstIndex { $0.number == ayah.number } ?? 0
        lastError = nil
        loadCurrentAyah()
    }

    /// Play/pause the given ayah: toggles if it is the current one, else starts it.
    func toggle(surah: Surah, ayah: Ayah) {
        if current == ayah.ref {
            isPlaying ? pause() : resume()
        } else {
            play(surah: surah, from: ayah)
        }
    }

    func pause() {
        guard current != nil else { return }
        player.pause()
        isPlaying = false
        updateNowPlaying()
    }

    func resume() {
        guard current != nil, player.currentItem != nil else { return }
        // The system deactivates our session during an interruption and the
        // lock-screen Play command also routes here, so re-activate (idempotent)
        // before asking the player to run — otherwise rate flips but no audio plays.
        activateSession()
        player.rate = rate
        isPlaying = true
        UIApplication.shared.isIdleTimerDisabled = settings?.keepAwake ?? false
        updateNowPlaying()
    }

    func playNext() {
        guard index + 1 < queue.count else { return }
        index += 1
        loadCurrentAyah()
    }

    func playPrevious() {
        guard index - 1 >= 0 else { return }
        index -= 1
        loadCurrentAyah()
    }

    func stop() {
        player.pause()
        player.replaceCurrentItem(with: nil)
        teardownItemObservers()
        isPlaying = false
        isLoading = false
        current = nil
        queue = []
        nowPlaying.nowPlayingInfo = nil
        UIApplication.shared.isIdleTimerDisabled = false
        try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
    }

    /// Re-apply the playback rate when the user changes it mid-recitation.
    func syncRate() {
        guard isPlaying else { return }
        player.rate = rate
        updateNowPlaying()
    }

    // MARK: - Loading

    private func loadCurrentAyah() {
        guard index >= 0, index < queue.count else { stop(); return }
        let ayah = queue[index]
        current = ayah.ref
        settings?.rememberPosition(ayah.ref)
        candidates = Reciters.audioCandidates(reciter: reciter, ayah: ayah)
        candidateIndex = 0
        loadCandidate()
    }

    private func loadCandidate() {
        teardownItemObservers()
        guard candidateIndex < candidates.count else {
            isLoading = false
            lastError = "تعذّر تشغيل الصوت. تحقّق من الاتصال بالإنترنت."
            stop()
            return
        }
        isLoading = true
        let item = AVPlayerItem(url: candidates[candidateIndex])

        statusObservation = item.observe(\.status, options: [.new, .initial]) { [weak self] item, _ in
            Task { @MainActor in self?.itemStatusChanged(item) }
        }
        endObserver = NotificationCenter.default.addObserver(
            forName: .AVPlayerItemDidPlayToEndTime, object: item, queue: .main
        ) { [weak self] _ in
            Task { @MainActor in
                // Drop a late end-callback for an item we have already replaced.
                guard let self, item === self.player.currentItem else { return }
                self.playbackEnded()
            }
        }
        player.replaceCurrentItem(with: item)
    }

    private func itemStatusChanged(_ item: AVPlayerItem) {
        // Ignore stale callbacks from an item we have already replaced.
        guard item === player.currentItem else { return }
        switch item.status {
        case .readyToPlay:
            isLoading = false
            activateSession()
            player.rate = rate
            isPlaying = true
            UIApplication.shared.isIdleTimerDisabled = settings?.keepAwake ?? false
            updateNowPlaying()
        case .failed:
            candidateIndex += 1
            loadCandidate()
        default:
            break
        }
    }

    private func playbackEnded() {
        if repeatOne {
            player.seek(to: .zero)
            player.rate = rate
            updateNowPlaying()
            return
        }
        if (settings?.continuousPlay ?? true), index + 1 < queue.count {
            index += 1
            loadCurrentAyah()
        } else {
            stop()
        }
    }

    // MARK: - Audio session, interruptions, route changes

    private func activateSession() {
        let session = AVAudioSession.sharedInstance()
        try? session.setCategory(.playback, mode: .spokenAudio)
        try? session.setActive(true)
    }

    private func observeSession() {
        let center = NotificationCenter.default
        interruptionObserver = center.addObserver(
            forName: AVAudioSession.interruptionNotification, object: nil, queue: .main
        ) { [weak self] note in
            Task { @MainActor in self?.handleInterruption(note) }
        }
        routeObserver = center.addObserver(
            forName: AVAudioSession.routeChangeNotification, object: nil, queue: .main
        ) { [weak self] note in
            Task { @MainActor in self?.handleRouteChange(note) }
        }
    }

    private func handleInterruption(_ note: Notification) {
        guard let raw = note.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt,
              let type = AVAudioSession.InterruptionType(rawValue: raw) else { return }
        switch type {
        case .began:
            pause()
        case .ended:
            let opts = (note.userInfo?[AVAudioSessionInterruptionOptionKey] as? UInt)
                .map { AVAudioSession.InterruptionOptions(rawValue: $0) } ?? []
            if opts.contains(.shouldResume) { resume() }
        @unknown default:
            break
        }
    }

    private func handleRouteChange(_ note: Notification) {
        guard let raw = note.userInfo?[AVAudioSessionRouteChangeReasonKey] as? UInt,
              let reason = AVAudioSession.RouteChangeReason(rawValue: raw) else { return }
        if reason == .oldDeviceUnavailable { pause() }   // e.g. headphones unplugged
    }

    // MARK: - Remote command centre (lock screen / Control Center)

    private func configureRemoteCommands() {
        let center = MPRemoteCommandCenter.shared()
        center.playCommand.isEnabled = true
        center.pauseCommand.isEnabled = true
        center.nextTrackCommand.isEnabled = true
        center.previousTrackCommand.isEnabled = true
        center.togglePlayPauseCommand.isEnabled = true

        center.playCommand.addTarget { [weak self] _ in
            Task { @MainActor in self?.resume() }; return .success
        }
        center.pauseCommand.addTarget { [weak self] _ in
            Task { @MainActor in self?.pause() }; return .success
        }
        center.togglePlayPauseCommand.addTarget { [weak self] _ in
            Task { @MainActor in guard let self else { return }; self.isPlaying ? self.pause() : self.resume() }
            return .success
        }
        center.nextTrackCommand.addTarget { [weak self] _ in
            Task { @MainActor in self?.playNext() }; return .success
        }
        center.previousTrackCommand.addTarget { [weak self] _ in
            Task { @MainActor in self?.playPrevious() }; return .success
        }
    }

    private func updateNowPlaying() {
        guard let ref = current,
              let surah = QuranLibrary.shared.surah(ref.surah) else {
            nowPlaying.nowPlayingInfo = nil
            return
        }
        var info: [String: Any] = [
            MPMediaItemPropertyTitle: "\(surah.name) • آية \(ArabicText.digits(ref.ayah))",
            MPMediaItemPropertyArtist: reciter.arabicName,
            MPMediaItemPropertyAlbumTitle: "القرآن الكريم",
            MPNowPlayingInfoPropertyPlaybackRate: isPlaying ? rate : 0.0,
        ]
        if let item = player.currentItem, item.status == .readyToPlay {
            let duration = item.duration.seconds
            if duration.isFinite { info[MPMediaItemPropertyPlaybackDuration] = duration }
            info[MPNowPlayingInfoPropertyElapsedPlaybackTime] = player.currentTime().seconds
        }
        nowPlaying.nowPlayingInfo = info
    }

    // MARK: - Cleanup

    private func teardownItemObservers() {
        statusObservation?.invalidate()
        statusObservation = nil
        if let endObserver {
            NotificationCenter.default.removeObserver(endObserver)
            self.endObserver = nil
        }
    }
}
