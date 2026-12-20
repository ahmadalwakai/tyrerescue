import SwiftUI

/// The app shell: four tabs with a floating mini-player above the tab bar.
struct RootView: View {
    @Environment(AppSettings.self) private var settings
    @Environment(AudioPlayer.self) private var player
    @State private var showingPlayer = false

    var body: some View {
        ZStack(alignment: .bottom) {
            TabView {
                SurahListView()
                    .tabItem { Label("السور", systemImage: "book.closed") }

                SearchView()
                    .tabItem { Label("بحث", systemImage: "magnifyingglass") }

                BookmarksView()
                    .tabItem { Label("المرجعية", systemImage: "bookmark") }

                SettingsView()
                    .tabItem { Label("الإعدادات", systemImage: "gearshape") }
            }

            if player.current != nil {
                MiniPlayerBar { showingPlayer = true }
                    .padding(.horizontal, 10)
                    .padding(.bottom, 52)   // clear the tab bar
                    .transition(.move(edge: .bottom).combined(with: .opacity))
            }
        }
        .animation(.snappy, value: player.current)
        .preferredColorScheme(settings.theme.colorScheme)
        .tint(.accentColor)
        .sheet(isPresented: $showingPlayer) { PlayerSheet() }
    }
}
