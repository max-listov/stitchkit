# Upgrading stitchkit-macos

## Released migration: 0.2.0

### open-for-whom

**Who must act:** apps that set `open` of `StitchApp`, or that call `StitchApp.showInDock()` while they start.

1. Take the argument of `open`, and give it to the window:

   ```swift
   // Before
   app.open = { window.show() }

   // After
   app.open = { window.show(as: $0) } // a `StitchWindow`
   ```

2. A window of your own calls `StitchApp.showInDock(as: arrival)`, and with `.behind` it is ordered with
   `orderBack` instead of `makeKeyAndOrderFront`. `window.stitchArrive(arrival, isNew: true)` does that.
3. Delete a copy of `StitchApp.startedBehind` that you kept for a window that opens later.
