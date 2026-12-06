import SwiftUI

@main
struct QuranApp: App {
    @State private var settings = AppSettings()
    @State private var bookmarks = BookmarkStore()
    @State private var player = AudioPlayer()

    init() {
        FontLoader.registerFonts()
    }

    var body: some Scene {
        WindowGroup {
            RootView()
                .environment(settings)
                .environment(bookmarks)
                .environment(player)
                // The whole UI reads right-to-left; set it once here (per RTL guidance)
                // and never also force per-view trailing alignment.
                .environment(\.layoutDirection, .rightToLeft)
                .task {
                    // Give the player a live handle on user settings.
                    if player.settings == nil { player.settings = settings }
                }
        }
    }
}
