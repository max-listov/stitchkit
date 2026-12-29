import SwiftUI

#if os(macOS)
typealias StitchPicture = NSImage
#else
typealias StitchPicture = UIImage
#endif

extension Image {
    init(stitch picture: StitchPicture) {
        #if os(macOS)
        self.init(nsImage: picture)
        #else
        self.init(uiImage: picture)
        #endif
    }
}

/// Small pictures by a word, such as the marks of agents. `macosMarksSource` of the package writes them
/// into the build:
///
///     if let mark = StitchMarks.agents.image("Claude Code", size: 14) { Image(stitch: mark) }
@MainActor
final class StitchMarks {
    nonisolated struct Drawing: Sendable {
        /// It has no colours of its own.
        var takesTextColor: Bool
        /// In Base64.
        var png: String
    }

    private nonisolated let drawings: [String: Drawing]
    private nonisolated let aliases: [String: String]
    private var drawn: [String: StitchPicture] = [:]

    nonisolated init(_ drawings: [String: Drawing], aliases: [String: String]) {
        (self.drawings, self.aliases) = (drawings, aliases)
    }

    /// Every word that has a mark, for a check of the app that all of them can be drawn.
    nonisolated var words: [String] { drawings.keys.sorted() }

    /// The word of the mark for a name that a program gives itself, by its first word: “claude-code
    /// 2.1” is “claude”. nil: there is none, which is no reason to guess.
    nonisolated func word(for name: String) -> String? {
        let first = String(name.lowercased().prefix { $0.isLetter })
        let word = aliases[first] ?? first
        return drawings[word] == nil ? nil : word
    }

    /// `size` is the side in points.
    func image(_ name: String, size: CGFloat) -> StitchPicture? {
        guard let word = word(for: name), let drawing = drawings[word] else { return nil }
        let key = "\(word) \(size)"
        if let image = drawn[key] { return image }
        guard let data = Data(base64Encoded: drawing.png),
            let image = Self.picture(data, size, takesTextColor: drawing.takesTextColor)
        else { return nil }
        drawn[key] = image
        return image
    }

    private static func picture(_ png: Data, _ size: CGFloat, takesTextColor: Bool) -> StitchPicture? {
        #if os(macOS)
        guard let image = NSImage(data: png) else { return nil }
        image.size = NSSize(width: size, height: size)
        image.isTemplate = takesTextColor
        return image
        #else
        // A picture of an iPhone says its size by how many of its pixels stand in one point.
        guard let drawn = UIImage(data: png)?.cgImage else { return nil }
        return UIImage(cgImage: drawn, scale: CGFloat(drawn.width) / size, orientation: .up)
            .withRenderingMode(takesTextColor ? .alwaysTemplate : .alwaysOriginal)
        #endif
    }
}
