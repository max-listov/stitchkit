import AppKit

/// The parts of a window side by side: the sidebar, what is worked on, and the details of what is chosen
/// there. The details come with a choice until the person closes them.
@MainActor
final class StitchSplit: NSSplitViewController {
    /// A part at the side and how narrow and wide the person can make it.
    @MainActor
    struct Side {
        var controller: NSViewController
        var width: ClosedRange<CGFloat>
    }

    /// What the person decided. The parts go with the window, and this stays with the app, so keep one
    /// beside the window.
    @MainActor
    final class Choice {
        /// The person closed the details, so a choice in the list does not open them again.
        var detailsStayClosed = false
    }

    let sidebar: NSSplitViewItem
    let details: NSSplitViewItem?
    let choice: Choice

    /// macOS keeps the widths under `name`.
    init(
        name: String?, sidebar: Side, main: NSViewController, minWidth: CGFloat, details: Side? = nil,
        choice: Choice = Choice()
    ) {
        self.choice = choice
        self.sidebar = NSSplitViewItem(sidebarWithViewController: sidebar.controller)
        self.sidebar.minimumThickness = sidebar.width.lowerBound
        self.sidebar.maximumThickness = sidebar.width.upperBound
        self.details = details.map { side in
            let item = NSSplitViewItem(inspectorWithViewController: side.controller)
            item.minimumThickness = side.width.lowerBound
            item.maximumThickness = side.width.upperBound
            item.isCollapsed = true
            return item
        }
        super.init(nibName: nil, bundle: nil)
        let middle = NSSplitViewItem(viewController: main)
        middle.minimumThickness = minWidth
        splitViewItems = [self.sidebar, middle] + (self.details.map { [$0] } ?? [])
        splitView.autosaveName = name
    }
    required init?(coder: NSCoder) { nil }

    var showsDetails: Bool { details?.isCollapsed == false }

    /// Something was chosen.
    func offerDetails() {
        guard !choice.detailsStayClosed, let details, details.isCollapsed else { return }
        details.animator().isCollapsed = false
    }

    /// The person's own switch.
    @objc func toggleDetails() {
        guard let details else { return }
        choice.detailsStayClosed = !details.isCollapsed
        details.animator().isCollapsed.toggle()
    }

    /// Without a motion, for a place that is opened as a whole.
    func setDetails(open: Bool) { details?.isCollapsed = !open }
}
