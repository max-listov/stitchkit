import CoreGraphics

/// Where something stands beside a place on the screen: a hint, a popover, the panel of the menu bar. All
/// values are those of the screen, whose y grows upwards, so `.minY` is under the place.
nonisolated enum StitchPlacement {
    /// The side that shows most of it, the wanted one first: where it has no room, the opposite one, and with
    /// `turns` one of the other two after that.
    static func edge(
        for size: CGSize, around: CGRect, in room: CGRect, wanted: CGRectEdge, gap: CGFloat = 0,
        turns: Bool = false
    ) -> CGRectEdge {
        let others: [CGRectEdge] = wanted.isUpright ? [.maxXEdge, .minXEdge] : [.minYEdge, .maxYEdge]
        var best = (edge: wanted, shown: -CGFloat.infinity)
        for edge in [wanted, wanted.opposite] + (turns ? others : []) {
            let limit = limit(at: edge, of: around, in: room, gap: gap)
            let shown = min(size.width, limit.width) * min(size.height, limit.height)
            if shown > best.shown { best = (edge, shown) }
        }
        return best.edge
    }

    /// How large it can be there without going over an edge of the screen.
    static func limit(
        at edge: CGRectEdge, of around: CGRect, in room: CGRect, gap: CGFloat = 0
    ) -> CGSize {
        switch edge {
        case .minYEdge: CGSize(width: room.width, height: max(0, around.minY - gap - room.minY))
        case .maxYEdge: CGSize(width: room.width, height: max(0, room.maxY - around.maxY - gap))
        case .minXEdge: CGSize(width: max(0, around.minX - gap - room.minX), height: room.height)
        case .maxXEdge: CGSize(width: max(0, room.maxX - around.maxX - gap), height: room.height)
        }
    }

    /// The wanted start of something so long, moved until it lies between the two ends. What is longer than the
    /// room begins with it.
    static func slide(_ wanted: CGFloat, length: CGFloat, from start: CGFloat, to end: CGFloat) -> CGFloat {
        min(max(wanted, start), max(start, end - length))
    }

    /// The same frame, moved into the room.
    static func inside(_ frame: CGRect, _ room: CGRect) -> CGRect {
        CGRect(
            x: slide(frame.minX, length: frame.width, from: room.minX, to: room.maxX),
            y: slide(frame.minY, length: frame.height, from: room.minY, to: room.maxY),
            width: frame.width, height: frame.height)
    }
}

nonisolated extension CGRectEdge {
    /// It stands over or under the place, not beside it.
    var isUpright: Bool { self == .minYEdge || self == .maxYEdge }
    var opposite: CGRectEdge {
        switch self {
        case .minXEdge: .maxXEdge
        case .maxXEdge: .minXEdge
        case .minYEdge: .maxYEdge
        case .maxYEdge: .minYEdge
        }
    }
}
