/** Asks the person at the device to prove who they are, for an app that decides on their behalf. */
export const runtimeOwnerCheck = `#if canImport(LocalAuthentication)
import LocalAuthentication

/// Touch ID, Face ID or the password of the device.
///
/// A program that controls the screen can press a button of this app; it cannot pass this. The
/// answer stays inside the app: a service that acts on it checks that the caller is this app.
public enum StitchOwnerCheck {
    /// Returns \`false\` when the person cancels, and throws \`LAError\` when they cannot be asked.
    /// The system shows \`reason\` after the name of the app: "Home wants to <reason>". Its window closes
    /// when the task is cancelled, and that is \`false\` too.
    public static func pass(reason: String) async throws -> Bool {
        let window = Window()
        do {
            return try await withTaskCancellationHandler {
                try await window.context
                    .evaluatePolicy(.deviceOwnerAuthentication, localizedReason: reason)
            } onCancel: {
                window.context.invalidate()
            }
        } catch let error as LAError
            where [.userCancel, .appCancel, .systemCancel, .invalidContext].contains(error.code)
        {
            return false
        }
    }

    /// A cancellation runs on another thread, and all it does there is \`invalidate\`.
    private final class Window: @unchecked Sendable { let context = LAContext() }
}
#endif`;
