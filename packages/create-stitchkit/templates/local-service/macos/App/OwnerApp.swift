import SwiftUI

/// `@State` is a macro since the macOS 27 SDK, and the plugin it needs comes only with Xcode. The type
/// behind it builds with the Command Line Tools alone.
private typealias ViewState = SwiftUI.State

/// The owner's place in the menu bar: which programs there are, and what they ask for.
@main
struct OwnerApp: App {
    @ViewState private var owner = Owner()

    var body: some Scene {
        MenuBarExtra(
            AppInfo.name,
            systemImage: owner.questions.isEmpty ? "switch.2" : "questionmark.bubble.fill"
        ) {
            OwnerPanel(owner: owner)
        }
        .menuBarExtraStyle(.window)
    }
}
