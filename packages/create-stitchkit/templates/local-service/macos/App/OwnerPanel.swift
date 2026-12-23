import SwiftUI

struct OwnerPanel: View {
    let owner: Owner

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            if !owner.isCurrent {
                Label("The service is not running", systemImage: "bolt.slash")
                    .foregroundStyle(.secondary)
            }
            ForEach(owner.questions, id: \.id) { question in
                VStack(alignment: .leading, spacing: 6) {
                    Text("\(question.program) wants to switch things").font(.headline)
                    HStack {
                        Button("Allow…") { Task { await owner.allow(question) } }
                            .keyboardShortcut(.defaultAction)
                        Button("Deny") { Task { await owner.deny(question) } }
                    }
                }
                Divider()
            }
            if owner.programs.isEmpty {
                Text("No program has connected yet").foregroundStyle(.secondary)
            }
            ForEach(owner.programs, id: \.id) { program in
                HStack {
                    Text(program.name)
                    Spacer()
                    Text(program.policy.control ? "May switch" : "Looks only")
                        .foregroundStyle(.secondary)
                    Button("Remove", systemImage: "xmark") { Task { await owner.revoke(program) } }
                        .labelStyle(.iconOnly)
                        .buttonStyle(.borderless)
                }
            }
            if let problem = owner.problem {
                Text(problem).foregroundStyle(.red)
            }
            Divider()
            Button("Quit \(AppInfo.name)") { NSApplication.shared.terminate(nil) }
                .buttonStyle(.borderless)
        }
        .padding()
        .frame(width: 320)
        // What was asked for on a stopped service cannot be answered.
        .disabled(!owner.isCurrent && !owner.questions.isEmpty)
    }
}
