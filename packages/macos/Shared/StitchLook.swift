import SwiftUI

// What a Mac and an iPhone both have, each in its own way, under one name: so a view that both show is
// written once. The values on a Mac are those of the system's own controls. What an app looks like beyond
// this is its own.

extension Color {
    #if os(macOS)
    /// Behind everything.
    nonisolated static let stitchWindow = Color(nsColor: .windowBackgroundColor)
    /// Behind what is read or written.
    nonisolated static let stitchPage = Color(nsColor: .textBackgroundColor)
    /// Between two things.
    nonisolated static let stitchEdge = Color(nsColor: .separatorColor)
    /// Under a small thing that stands out a little.
    nonisolated static let stitchFill = Color(nsColor: .quaternarySystemFill)
    #else
    /// Behind everything.
    nonisolated static let stitchWindow = Color(uiColor: .systemGroupedBackground)
    /// Behind what is read or written.
    nonisolated static let stitchPage = Color(uiColor: .secondarySystemGroupedBackground)
    /// Between two things.
    nonisolated static let stitchEdge = Color(uiColor: .separator)
    /// Under a small thing that stands out a little.
    nonisolated static let stitchFill = Color(uiColor: .quaternarySystemFill)
    #endif
}

/// Sizes of text by what it is for. They are styles of the system, so on an iPhone they follow the size
/// that the person chose.
extension Font {
    /// What is read: 13 points on a Mac, 17 on an iPhone.
    nonisolated static let stitchBody = Font.body
    #if os(macOS)
    /// A row, a button: 12 points, 15 on an iPhone.
    nonisolated static let stitchRow = Font.callout
    /// What stands under a row: 11 points, 13 on an iPhone.
    nonisolated static let stitchDetail = Font.subheadline
    #else
    /// A row, a button: 15 points, 12 on a Mac.
    nonisolated static let stitchRow = Font.subheadline
    /// What stands under a row: 13 points, 11 on a Mac.
    nonisolated static let stitchDetail = Font.footnote
    #endif
    /// A time, a count: 10 points on a Mac, 12 on an iPhone.
    nonisolated static let stitchFine = Font.caption
}

/// Distances in points, the same on both.
nonisolated enum StitchSpace {
    /// Two lines of one thing.
    static let line: CGFloat = 2
    /// An icon and its word.
    static let word: CGFloat = 4
    /// Things of one group.
    static let item: CGFloat = 8
    /// Groups.
    static let group: CGFloat = 12
    /// The content and the edge of the window or screen.
    static let edge: CGFloat = 16
}

/// Round corners in points, the same on both.
nonisolated enum StitchCorner {
    /// A field, a button.
    static let control: CGFloat = 8
    /// A box with several things in it.
    static let card: CGFloat = 12
    /// A panel that stands alone.
    static let panel: CGFloat = 20
}

/// Icons of the system by what they say, so that both say it with the same one.
nonisolated enum StitchSymbol: String, CaseIterable, Sendable {
    case warning = "exclamationmark.triangle"
    case failed = "xmark.circle.fill"
    case done = "checkmark.circle.fill"
    case chosen = "checkmark"
    case info = "info.circle"
    case more = "ellipsis"
    case close = "xmark"
    case pinned = "pin.fill"
    case search = "magnifyingglass"
    case conversation = "bubble.left.and.bubble.right"
    case letter = "envelope"
    case computer = "desktopcomputer"
}

extension Image {
    init(stitch symbol: StitchSymbol) { self.init(systemName: symbol.rawValue) }
}

extension Label where Title == Text, Icon == Image {
    init(_ words: some StringProtocol, stitch symbol: StitchSymbol) {
        self.init(words, systemImage: symbol.rawValue)
    }
}
