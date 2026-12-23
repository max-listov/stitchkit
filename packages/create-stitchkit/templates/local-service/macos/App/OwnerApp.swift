import SwiftUI

/// The owner's place in the menu bar: which programs there are, and what they ask for.
@main
struct OwnerApp: App {
    @State private var owner = Owner()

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
