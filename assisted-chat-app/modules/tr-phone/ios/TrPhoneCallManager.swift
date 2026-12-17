import AVFAudio
import CallKit
import Foundation
import PushKit
import UIKit
import VonageClientSDKVoice

/// The phone line on this iPhone.
///
/// A customer calls our number; the website sends this iPhone a VoIP push and
/// iOS wakes the app, even when it is closed. The call shows on the iPhone's
/// own call screen (CallKit). Answering signs in to Vonage as this admin and
/// joins the customer, who has been hearing the ring tone all along.
///
/// Everything here runs on the main queue.
final class TrPhoneCallManager: NSObject {
  static let shared = TrPhoneCallManager()

  enum Direction: String {
    case incoming
    case outgoing
    /// The "Ring my iPhone" test: nobody is on the line.
    case test
  }

  final class Call {
    let uuid = UUID()
    let direction: Direction
    /// Our call id on the website, for an incoming call.
    let lineCallId: String?
    /// E.164 digits (incoming) or what was dialled (outgoing).
    let number: String?
    let caller: String
    /// What the caller pressed in the website's menu: emergency, garage or enquiry.
    let department: String?
    var vonageCallId: String?
    var answered = false
    var connected = false
    var connectedAt: Date?
    var muted = false
    var speaker = false
    var watcher: Timer?
    var deadline: DispatchWorkItem?

    init(direction: Direction, lineCallId: String?, number: String?, caller: String, department: String? = nil) {
      self.direction = direction
      self.lineCallId = lineCallId
      self.number = number
      self.caller = caller
      self.department = department
    }
  }

  private let provider: CXProvider
  private let callController = CXCallController()
  private let client: VGVoiceClient
  private var registry: PKPushRegistry?
  private var started = false
  /// A Vonage sign-in may still be open; the next call signs in afresh.
  private var hadSession = false
  /// Vonage legs that ended before we learned their id (a very quick hang-up).
  private var endedVonageCalls = Set<String>()
  /// CallKit has switched the call's audio on (between didActivate and didDeactivate).
  private var audioActive = false

  private(set) var voipToken: String?
  private(set) var call: Call?

  /// Events for JavaScript, while the app is running.
  var onEvent: ((String, [String: Any?]) -> Void)?

  private override init() {
    let configuration = CXProviderConfiguration()
    configuration.supportsVideo = false
    configuration.maximumCallGroups = 1
    configuration.maximumCallsPerCallGroup = 1
    configuration.supportedHandleTypes = [.phoneNumber, .generic]
    configuration.includesCallsInRecents = false
    provider = CXProvider(configuration: configuration)
    // CallKit owns the audio session; Vonage plays only once CallKit says so.
    VGVoiceClient.isUsingCallKit = true
    client = VGVoiceClient()
    super.init()
    client.setConfig(VGClientConfig(region: .EU))
    client.delegate = self
    provider.setDelegate(self, queue: nil)
    // The speaker can also be switched on the iPhone's own call screen.
    NotificationCenter.default.addObserver(forName: AVAudioSession.routeChangeNotification, object: nil, queue: .main) { [weak self] _ in
      self?.audioRouteChanged()
    }
  }

  /// Starts listening for call pushes. Safe to call more than once.
  func start() {
    guard !started else { return }
    started = true
    let registry = PKPushRegistry(queue: .main)
    registry.delegate = self
    registry.desiredPushTypes = [.voIP]
    self.registry = registry
  }

  // MARK: - Calling out

  func startCall(number: String, displayName: String, done: @escaping (String?) -> Void) {
    guard call == nil else { done("A call is already in progress."); return }
    let entry = Call(direction: .outgoing, lineCallId: nil, number: number, caller: displayName)
    call = entry
    let action = CXStartCallAction(call: entry.uuid, handle: CXHandle(type: .phoneNumber, value: number))
    action.contactIdentifier = displayName
    callController.request(CXTransaction(action: action)) { [weak self] error in
      DispatchQueue.main.async {
        if let error {
          if self?.call === entry { self?.call = nil }
          done(error.localizedDescription)
        } else {
          done(nil)
        }
      }
    }
  }

  func endCurrentCall() {
    guard let entry = call else { return }
    callController.request(CXTransaction(action: CXEndCallAction(call: entry.uuid))) { _ in }
  }

  // MARK: - Buttons in the app

  /// Answer from the app's own screen: the same answer as the iPhone's call screen.
  func answerCurrentCall() -> Bool {
    guard let entry = call, entry.direction != .outgoing, !entry.answered else { return false }
    callController.request(CXTransaction(action: CXAnswerCallAction(call: entry.uuid))) { _ in }
    return true
  }

  func setMuted(_ muted: Bool) -> Bool {
    guard let entry = call, entry.vonageCallId != nil else { return false }
    callController.request(CXTransaction(action: CXSetMutedCallAction(call: entry.uuid, muted: muted))) { _ in }
    return true
  }

  func setSpeaker(_ on: Bool) -> Bool {
    guard let entry = call, entry.answered || entry.direction == .outgoing else { return false }
    // Before CallKit switches the call's audio on, remember the choice; didActivate applies it.
    if audioActive {
      do {
        try AVAudioSession.sharedInstance().overrideOutputAudioPort(on ? .speaker : .none)
      } catch {
        return false
      }
    }
    entry.speaker = on
    emit(entry, state: state(of: entry))
    return true
  }

  /// Keypad presses, for a menu on the other end ("press 1 for…").
  func sendDigits(_ digits: String) -> Bool {
    let clean = digits.filter { "0123456789*#".contains($0) }
    guard let entry = call, entry.vonageCallId != nil, !clean.isEmpty else { return false }
    callController.request(CXTransaction(action: CXPlayDTMFCallAction(call: entry.uuid, digits: clean, type: .singleTone))) { _ in }
    return true
  }

  private func audioRouteChanged() {
    // Before the call's audio is on, the iPhone's own speaker is the default route: not a choice.
    guard audioActive, let entry = call else { return }
    let onSpeaker = AVAudioSession.sharedInstance().currentRoute.outputs.contains { $0.portType == .builtInSpeaker }
    guard onSpeaker != entry.speaker else { return }
    entry.speaker = onSpeaker
    emit(entry, state: state(of: entry))
  }

  private func state(of entry: Call) -> String {
    // An outgoing call is "connecting" until the other phone picks up; only incoming calls ring here.
    entry.connected ? "connected" : (entry.answered || entry.direction == .outgoing) ? "connecting" : "ringing"
  }

  func snapshot() -> [String: Any?]? {
    guard let entry = call else { return nil }
    return describe(entry, state: state(of: entry), reason: nil)
  }

  /// The admin signed out, or another one signed in: their Vonage sign-in goes too.
  func dropSession() {
    guard hadSession, call == nil else { return }
    hadSession = false
    client.deleteSession { _ in }
  }

  func requestMicrophone(_ done: @escaping (Bool) -> Void) {
    if #available(iOS 17.0, *) {
      AVAudioApplication.requestRecordPermission { granted in DispatchQueue.main.async { done(granted) } }
    } else {
      AVAudioSession.sharedInstance().requestRecordPermission { granted in DispatchQueue.main.async { done(granted) } }
    }
  }

  // MARK: - Ringing

  /// What the ringing screen shows: the key the caller pressed, before who is
  /// calling ("Emergency · 07911 123456"), so it is clear before answering.
  /// The same short names as the app's call list.
  static func ringName(caller: String, department: String?) -> String {
    switch department {
    case "emergency": return "Emergency · \(caller)"
    case "garage": return "Garage · \(caller)"
    case "enquiry": return "Enquiry · \(caller)"
    default: return caller
    }
  }

  private func reportIncoming(_ info: [String: Any], completion: @escaping () -> Void) {
    let kind = info["kind"] as? String
    let lineCallId = (info["callId"] as? String).flatMap { $0.isEmpty ? nil : $0 }
    let caller = (info["caller"] as? String).flatMap { $0.isEmpty ? nil : $0 } ?? "Tyre Rescue line"
    let number = (info["callerNumber"] as? String).flatMap { $0.isEmpty ? nil : $0 }
    let department = (info["department"] as? String).flatMap { ["emergency", "garage", "enquiry"].contains($0) ? $0 : nil }
    let ringSeconds = max(10, min(40, (info["ringSeconds"] as? NSNumber)?.doubleValue ?? 25))

    let update = CXCallUpdate()
    update.remoteHandle = number.map { CXHandle(type: .phoneNumber, value: "+\($0)") } ?? CXHandle(type: .generic, value: caller)
    update.localizedCallerName = Self.ringName(caller: caller, department: department)
    update.hasVideo = false
    update.supportsHolding = false
    update.supportsGrouping = false
    update.supportsUngrouping = false
    update.supportsDTMF = true

    // Apple's rule: every call push shows a call, or iOS stops delivering them.
    // One this iPhone cannot take (a call is already on, or the push makes no
    // sense) shows and ends at once.
    let usable = kind == "test" || (kind == "call" && lineCallId != nil)
    let busy = call != nil
    let entry = Call(direction: kind == "test" ? .test : .incoming, lineCallId: lineCallId, number: number, caller: caller, department: department)
    if usable && !busy { call = entry }

    provider.reportNewIncomingCall(with: entry.uuid, update: update) { [weak self] error in
      DispatchQueue.main.async {
        defer { completion() }
        guard let self else { return }
        guard error == nil, usable, !busy else {
          if self.call === entry { self.call = nil }
          if error == nil { self.provider.reportCall(with: entry.uuid, endedAt: Date(), reason: .unanswered) }
          return
        }
        self.watchRinging(entry, ringSeconds: ringSeconds)
        self.emit(entry, state: "ringing")
      }
    }
  }

  /// Stops ringing once the ring time is up (the website stops a moment
  /// later), or as soon as it says the call was taken on another phone or the
  /// caller hung up.
  private func watchRinging(_ entry: Call, ringSeconds: Double) {
    let deadline = DispatchWorkItem { [weak self] in self?.stopRinging(entry, reason: .unanswered, why: "unanswered") }
    entry.deadline = deadline
    DispatchQueue.main.asyncAfter(deadline: .now() + ringSeconds, execute: deadline)
    guard entry.direction == .incoming, let lineCallId = entry.lineCallId else { return }
    entry.watcher = Timer.scheduledTimer(withTimeInterval: 2, repeats: true) { [weak self] _ in
      self?.checkStillRinging(entry, lineCallId: lineCallId)
    }
  }

  private func checkStillRinging(_ entry: Call, lineCallId: String) {
    guard call === entry, !entry.answered, let credentials = TrPhoneCredentials.load() else { return }
    let id = lineCallId.addingPercentEncoding(withAllowedCharacters: .alphanumerics.union(CharacterSet(charactersIn: "-"))) ?? lineCallId
    guard let url = URL(string: "\(credentials.apiBase)/api/mobile/admin/phone/line/calls/\(id)") else { return }
    var request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 5)
    request.setValue("Bearer \(credentials.token)", forHTTPHeaderField: "Authorization")
    URLSession.shared.dataTask(with: request) { [weak self] data, response, _ in
      guard let data, (response as? HTTPURLResponse)?.statusCode == 200,
            let body = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
            body["ringing"] as? Bool == false else { return }
      let elsewhere = body["answeredBy"] is String
      DispatchQueue.main.async {
        self?.stopRinging(entry, reason: elsewhere ? .answeredElsewhere : .remoteEnded, why: elsewhere ? "answered-elsewhere" : "caller-gone")
      }
    }.resume()
  }

  private func stopRinging(_ entry: Call, reason: CXCallEndedReason, why: String) {
    guard call === entry, !entry.answered else { return }
    provider.reportCall(with: entry.uuid, endedAt: Date(), reason: reason)
    finish(entry, why: why)
  }

  private func finish(_ entry: Call, why: String) {
    entry.watcher?.invalidate()
    entry.watcher = nil
    entry.deadline?.cancel()
    entry.deadline = nil
    if call === entry { call = nil }
    emit(entry, state: "ended", reason: why)
  }

  /// Tells the website this admin pressed Answer, so the customer is not sent
  /// to voicemail while the iPhone joins. False: the call is no longer ringing
  /// (taken on another phone, or the caller went). No answer from the website
  /// still lets the join try: the website decides who takes the call.
  private func announceAnswer(_ lineCallId: String, done: @escaping (Bool) -> Void) {
    let id = lineCallId.addingPercentEncoding(withAllowedCharacters: .alphanumerics.union(CharacterSet(charactersIn: "-"))) ?? lineCallId
    guard let credentials = TrPhoneCredentials.load(),
          let url = URL(string: "\(credentials.apiBase)/api/mobile/admin/phone/line/calls/\(id)/answering") else {
      done(true)
      return
    }
    var request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 4)
    request.httpMethod = "POST"
    request.setValue("Bearer \(credentials.token)", forHTTPHeaderField: "Authorization")
    URLSession.shared.dataTask(with: request) { _, response, _ in
      let status = (response as? HTTPURLResponse)?.statusCode
      DispatchQueue.main.async { done(status != 409) }
    }.resume()
  }

  // MARK: - Vonage

  /// Signs in to Vonage as this admin, afresh for every call (a sign-in left
  /// from earlier may have been dropped while the app slept), then starts a
  /// call leg: {"join": id} joins a waiting customer, {"to": number} dials out.
  private func connect(_ context: [String: String], done: @escaping (String?, String?) -> Void) {
    withSession { [weak self] error in
      guard let self else { return }
      if let error { done(nil, error); return }
      self.client.serverCall(context) { error, callId in
        DispatchQueue.main.async {
          if let callId, error == nil {
            done(callId, nil)
          } else {
            done(nil, error?.localizedDescription ?? "The call did not start.")
          }
        }
      }
    }
  }

  /// True once, for a leg Vonage ended before serverCall told us its id.
  private func endedEarly(_ vonageCallId: String) -> Bool {
    endedVonageCalls.remove(vonageCallId) != nil
  }

  private func withSession(retry: Bool = true, _ done: @escaping (String?) -> Void) {
    guard let credentials = TrPhoneCredentials.load(),
          let url = URL(string: "\(credentials.apiBase)/api/mobile/admin/phone/line/session") else {
      done("Sign in to Assisted Chat on this iPhone to take calls.")
      return
    }
    var request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 8)
    request.httpMethod = "POST"
    request.setValue("Bearer \(credentials.token)", forHTTPHeaderField: "Authorization")
    request.setValue("application/json", forHTTPHeaderField: "Content-Type")
    request.httpBody = Data("{}".utf8)
    URLSession.shared.dataTask(with: request) { [weak self] data, response, _ in
      DispatchQueue.main.async {
        guard let self else { return }
        guard (response as? HTTPURLResponse)?.statusCode == 200, let data,
              let body = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let token = body["token"] as? String else {
          done("The website did not sign this iPhone in to the phone line.")
          return
        }
        let signIn = {
          self.client.createSession(token) { error, _ in
            DispatchQueue.main.async {
              // Even a failed sign-in may have left something open: close it next time.
              self.hadSession = true
              if error == nil {
                done(nil)
              } else if retry {
                self.withSession(retry: false, done)
              } else {
                done(error?.localizedDescription ?? "Vonage did not sign this iPhone in.")
              }
            }
          }
        }
        if self.hadSession {
          self.hadSession = false
          self.client.deleteSession { _ in DispatchQueue.main.async { signIn() } }
        } else {
          signIn()
        }
      }
    }.resume()
  }

  // MARK: - Events

  private func describe(_ entry: Call, state: String, reason: String?) -> [String: Any?] {
    [
      "state": state,
      "direction": entry.direction.rawValue,
      "number": entry.number,
      "caller": entry.caller,
      "lineCallId": entry.lineCallId,
      "reason": reason,
      "department": entry.department,
      "muted": entry.muted,
      "speaker": entry.speaker,
      "connectedAt": entry.connectedAt.map { $0.timeIntervalSince1970 * 1000 },
    ]
  }

  private func emit(_ entry: Call, state: String, reason: String? = nil) {
    onEvent?("onCallState", describe(entry, state: state, reason: reason))
  }
}

// MARK: - PushKit

extension TrPhoneCallManager: PKPushRegistryDelegate {
  func pushRegistry(_ registry: PKPushRegistry, didUpdate pushCredentials: PKPushCredentials, for type: PKPushType) {
    guard type == .voIP else { return }
    voipToken = pushCredentials.token.map { String(format: "%02x", $0) }.joined()
    onEvent?("onVoipToken", ["token": voipToken])
  }

  func pushRegistry(_ registry: PKPushRegistry, didInvalidatePushTokenFor type: PKPushType) {
    guard type == .voIP else { return }
    voipToken = nil
    onEvent?("onVoipToken", ["token": nil])
  }

  func pushRegistry(
    _ registry: PKPushRegistry,
    didReceiveIncomingPushWith payload: PKPushPayload,
    for type: PKPushType,
    completion: @escaping () -> Void
  ) {
    guard type == .voIP else { completion(); return }
    reportIncoming(payload.dictionaryPayload["trPhone"] as? [String: Any] ?? [:], completion: completion)
  }
}

// MARK: - CallKit

extension TrPhoneCallManager: CXProviderDelegate {
  func providerDidReset(_ provider: CXProvider) {
    guard let entry = call else { return }
    if let id = entry.vonageCallId { client.hangup(id) { _ in } }
    finish(entry, why: "reset")
  }

  func provider(_ provider: CXProvider, perform action: CXAnswerCallAction) {
    guard let entry = call, entry.uuid == action.callUUID else { action.fail(); return }
    entry.answered = true
    entry.watcher?.invalidate()
    entry.watcher = nil
    entry.deadline?.cancel()
    entry.deadline = nil

    if entry.direction == .test {
      action.fulfill()
      entry.connected = true
      entry.connectedAt = Date()
      emit(entry, state: "connected")
      DispatchQueue.main.asyncAfter(deadline: .now() + 3) { [weak self] in
        guard let self, self.call === entry else { return }
        self.provider.reportCall(with: entry.uuid, endedAt: Date(), reason: .remoteEnded)
        self.finish(entry, why: "test-done")
      }
      return
    }

    guard let lineCallId = entry.lineCallId else { action.fail(); finish(entry, why: "failed"); return }
    emit(entry, state: "connecting")
    announceAnswer(lineCallId) { [weak self] stillRinging in
      guard let self else { return }
      // Hung up meanwhile.
      guard self.call === entry else { action.fail(); return }
      guard stillRinging else {
        action.fail()
        self.provider.reportCall(with: entry.uuid, endedAt: Date(), reason: .answeredElsewhere)
        self.finish(entry, why: "answered-elsewhere")
        return
      }
      self.join(entry, lineCallId: lineCallId, action: action)
    }
  }

  private func join(_ entry: Call, lineCallId: String, action: CXAnswerCallAction) {
    connect(["join": lineCallId]) { [weak self] vonageCallId, error in
      guard let self else { return }
      guard self.call === entry else {
        // Hung up while it was connecting.
        if let vonageCallId { self.client.hangup(vonageCallId) { _ in } }
        action.fail()
        return
      }
      if let vonageCallId, !self.endedEarly(vonageCallId) {
        entry.vonageCallId = vonageCallId
        entry.connected = true
        entry.connectedAt = Date()
        action.fulfill()
        self.emit(entry, state: "connected")
      } else {
        action.fail()
        self.provider.reportCall(with: entry.uuid, endedAt: Date(), reason: vonageCallId == nil ? .failed : .remoteEnded)
        self.finish(entry, why: vonageCallId == nil ? error ?? "failed" : "remote-ended")
      }
    }
  }

  func provider(_ provider: CXProvider, perform action: CXStartCallAction) {
    guard let entry = call, entry.uuid == action.callUUID, let number = entry.number else { action.fail(); return }
    emit(entry, state: "connecting")
    connect(["to": number]) { [weak self] vonageCallId, error in
      guard let self else { return }
      guard self.call === entry else {
        if let vonageCallId { self.client.hangup(vonageCallId) { _ in } }
        action.fail()
        return
      }
      if let vonageCallId, self.endedEarly(vonageCallId) {
        action.fail()
        self.finish(entry, why: "remote-ended")
      } else if let vonageCallId {
        entry.vonageCallId = vonageCallId
        action.fulfill()
        provider.reportOutgoingCall(with: entry.uuid, startedConnectingAt: Date())
        let update = CXCallUpdate()
        update.remoteHandle = CXHandle(type: .phoneNumber, value: number)
        update.localizedCallerName = entry.caller
        update.supportsDTMF = true
        provider.reportCall(with: entry.uuid, updated: update)
      } else {
        action.fail()
        self.finish(entry, why: error ?? "failed")
      }
    }
  }

  func provider(_ provider: CXProvider, perform action: CXEndCallAction) {
    guard let entry = call, entry.uuid == action.callUUID else { action.fulfill(); return }
    if let id = entry.vonageCallId { client.hangup(id) { _ in } }
    finish(entry, why: entry.answered || entry.direction == .outgoing ? "hung-up" : "declined")
    action.fulfill()
  }

  func provider(_ provider: CXProvider, perform action: CXSetMutedCallAction) {
    guard let entry = call, entry.uuid == action.callUUID, let id = entry.vonageCallId else { action.fail(); return }
    let muted = action.isMuted
    // If Vonage refuses, the button goes back: never show muted while the microphone is live.
    let done: (Error?) -> Void = { [weak self] error in
      guard error != nil else { return }
      DispatchQueue.main.async {
        guard let self, self.call === entry, entry.muted == muted else { return }
        entry.muted = !muted
        self.emit(entry, state: self.state(of: entry))
      }
    }
    if muted { client.mute(id) { error in done(error) } } else { client.unmute(id) { error in done(error) } }
    entry.muted = muted
    action.fulfill()
    emit(entry, state: state(of: entry))
  }

  func provider(_ provider: CXProvider, perform action: CXPlayDTMFCallAction) {
    guard let entry = call, entry.uuid == action.callUUID, let id = entry.vonageCallId else { action.fail(); return }
    client.sendDTMF(id, withDigits: action.digits) { _ in }
    action.fulfill()
  }

  func provider(_ provider: CXProvider, didActivate audioSession: AVAudioSession) {
    VGVoiceClient.enableAudio(audioSession)
    audioActive = true
    if let entry = call, entry.speaker {
      // Speaker was pressed while connecting; the route-change notice confirms it.
      try? audioSession.overrideOutputAudioPort(.speaker)
    } else {
      audioRouteChanged()
    }
  }

  func provider(_ provider: CXProvider, didDeactivate audioSession: AVAudioSession) {
    audioActive = false
    VGVoiceClient.disableAudio(audioSession)
  }
}

// MARK: - Vonage events

extension TrPhoneCallManager: VGVoiceClientDelegate {
  func voiceClient(_ client: VGVoiceClient, didReceiveInviteForCall callId: VGCallId, from caller: String, with type: VGVoiceChannelType) {
    // Nobody calls a staff user directly: calls reach this iPhone by our own push.
    client.reject(callId) { _ in }
  }

  func voiceClient(_ client: VGVoiceClient, didReceiveInviteCancelForCall callId: VGCallId, with reason: VGVoiceInviteCancelReason) {}

  func voiceClient(_ client: VGVoiceClient, didReceiveHangupForCall callId: VGCallId, withQuality callQuality: VGRTCQuality, reason: VGHangupReason) {
    DispatchQueue.main.async {
      guard let entry = self.call, entry.vonageCallId == callId else {
        // Ended before serverCall told us its id: remembered for when it does.
        if self.endedVonageCalls.count >= 20 { self.endedVonageCalls.removeAll() }
        self.endedVonageCalls.insert(callId)
        return
      }
      self.provider.reportCall(with: entry.uuid, endedAt: Date(), reason: .remoteEnded)
      self.finish(entry, why: "remote-ended")
    }
  }

  func voiceClient(_ client: VGVoiceClient, didReceiveLegStatusUpdateForCall callId: VGCallId, withLegId legId: VGCallId, andStatus status: VGLegStatus) {
    DispatchQueue.main.async {
      // The person we dialled picked up (our own leg answers at once).
      guard status == .answered, legId != callId, let entry = self.call, entry.vonageCallId == callId,
            entry.direction == .outgoing, !entry.connected else { return }
      entry.connected = true
      entry.connectedAt = Date()
      self.provider.reportOutgoingCall(with: entry.uuid, connectedAt: Date())
      self.emit(entry, state: "connected")
    }
  }

  func client(_ client: VGBaseClient, didReceiveSessionErrorWith reason: VGSessionErrorReason) {
    // The next call signs in afresh anyway.
  }
}
