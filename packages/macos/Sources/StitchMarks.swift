import AppKit

/// Small pictures by a word, such as the marks of agents. `macosMarksSource` of the package writes them
/// into the build:
///
///     if let mark = StitchMarks.agents.image("Claude Code", size: 14) { Image(nsImage: mark) }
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
    private var drawn: [String: NSImage] = [:]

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
    func image(_ name: String, size: CGFloat) -> NSImage? {
        guard let word = word(for: name), let drawing = drawings[word] else { return nil }
        let key = "\(word) \(size)"
        if let image = drawn[key] { return image }
        guard let data = Data(base64Encoded: drawing.png), let image = NSImage(data: data) else {
            return nil
        }
        image.size = NSSize(width: size, height: size)
        image.isTemplate = drawing.takesTextColor
        drawn[key] = image
        return image
    }
}
