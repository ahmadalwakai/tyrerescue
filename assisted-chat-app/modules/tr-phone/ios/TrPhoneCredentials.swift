import Foundation
import Security

/// Where our server is and the signed-in admin's session, so an answered call
/// can sign in to Vonage even when the app was closed and no JavaScript ran.
/// Kept in the Keychain, readable after the first unlock since the restart.
struct TrPhoneCredentials: Codable {
  let apiBase: String
  let token: String

  private static let service = "uk.tyrerescue.assistedchat.phone-line"
  private static let account = "credentials"

  private static var query: [String: Any] {
    [
      kSecClass as String: kSecClassGenericPassword,
      kSecAttrService as String: service,
      kSecAttrAccount as String: account,
    ]
  }

  static func load() -> TrPhoneCredentials? {
    var request = query
    request[kSecReturnData as String] = true
    request[kSecMatchLimit as String] = kSecMatchLimitOne
    var item: CFTypeRef?
    guard SecItemCopyMatching(request as CFDictionary, &item) == errSecSuccess, let data = item as? Data else { return nil }
    return try? JSONDecoder().decode(TrPhoneCredentials.self, from: data)
  }

  static func save(_ credentials: TrPhoneCredentials) -> Bool {
    guard let data = try? JSONEncoder().encode(credentials) else { return false }
    SecItemDelete(query as CFDictionary)
    var item = query
    item[kSecValueData as String] = data
    item[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
    return SecItemAdd(item as CFDictionary, nil) == errSecSuccess
  }

  static func clear() {
    SecItemDelete(query as CFDictionary)
  }
}
