import SwiftUI

/// `@State` for an app that also builds without Xcode. It is a macro since the macOS 27 SDK, and the
/// plugin it needs comes only with Xcode; the type behind it builds with the Command Line Tools alone.
typealias StitchState = SwiftUI.State
