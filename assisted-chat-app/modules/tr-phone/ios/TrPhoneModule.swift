import ExpoModulesCore

/// JavaScript's handle on the phone line: sign-in details for answering,
/// the VoIP token the website rings, and calling out.
public class TrPhoneModule: Module {
  public func definition() -> ModuleDefinition {
    Name("TrPhone")

    Events("onVoipToken", "onCallState")

    OnCreate {
      DispatchQueue.main.async { TrPhoneCallManager.shared.start() }
    }

    OnStartObserving {
      TrPhoneCallManager.shared.onEvent = { [weak self] name, body in
        self?.sendEvent(name, body)
      }
    }

    OnStopObserving {
      TrPhoneCallManager.shared.onEvent = nil
    }

    /// Which Apple push service this build's VoIP token belongs to.
    Function("pushEnvironment") { () -> String in
      #if DEBUG
      return "sandbox"
      #else
      return "production"
      #endif
    }

    // The call manager lives on the main queue; only async functions can run there.
    AsyncFunction("getVoipToken") { () -> String? in
      TrPhoneCallManager.shared.voipToken
    }.runOnQueue(.main)

    Function("setCredentials") { (apiBase: String, token: String) -> Bool in
      DispatchQueue.main.async { TrPhoneCallManager.shared.dropSession() }
      return TrPhoneCredentials.save(TrPhoneCredentials(apiBase: apiBase, token: token))
    }

    Function("clearCredentials") {
      DispatchQueue.main.async { TrPhoneCallManager.shared.dropSession() }
      TrPhoneCredentials.clear()
    }

    AsyncFunction("requestMicrophone") { (promise: Promise) in
      TrPhoneCallManager.shared.requestMicrophone { granted in promise.resolve(granted) }
    }.runOnQueue(.main)

    AsyncFunction("startCall") { (number: String, displayName: String, promise: Promise) in
      TrPhoneCallManager.shared.startCall(number: number, displayName: displayName) { error in
        if let error {
          promise.reject("ERR_PHONE_CALL", error)
        } else {
          promise.resolve(nil)
        }
      }
    }.runOnQueue(.main)

    AsyncFunction("endCall") {
      TrPhoneCallManager.shared.endCurrentCall()
    }.runOnQueue(.main)

    AsyncFunction("answerCall") { () -> Bool in
      TrPhoneCallManager.shared.answerCurrentCall()
    }.runOnQueue(.main)

    AsyncFunction("setMuted") { (muted: Bool) -> Bool in
      TrPhoneCallManager.shared.setMuted(muted)
    }.runOnQueue(.main)

    AsyncFunction("setSpeaker") { (on: Bool) -> Bool in
      TrPhoneCallManager.shared.setSpeaker(on)
    }.runOnQueue(.main)

    AsyncFunction("sendDigits") { (digits: String) -> Bool in
      TrPhoneCallManager.shared.sendDigits(digits)
    }.runOnQueue(.main)

    AsyncFunction("currentCall") { () -> [String: Any]? in
      TrPhoneCallManager.shared.snapshot()?.compactMapValues { $0 }
    }.runOnQueue(.main)
  }
}
