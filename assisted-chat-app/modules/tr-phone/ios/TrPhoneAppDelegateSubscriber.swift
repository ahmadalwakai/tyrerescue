import ExpoModulesCore

/// Starts listening for call pushes as the app launches. iOS may launch the
/// app in the background just to deliver one, before any JavaScript runs, so
/// this cannot wait for the React Native side.
public class TrPhoneAppDelegateSubscriber: ExpoAppDelegateSubscriber {
  public func application(
    _ application: UIApplication,
    didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]? = nil
  ) -> Bool {
    TrPhoneCallManager.shared.start()
    return true
  }
}
