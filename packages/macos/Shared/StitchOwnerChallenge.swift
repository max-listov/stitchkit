import CryptoKit
import Foundation

/// What a phone shows its owner and signs. The owner sees these words and no others: they are in the bytes
/// that are signed, and whoever carries the bytes cannot change a letter.
///
/// `createMacosOwnerAsks` of `stitchkit/service-host/macos` makes the one that allows something, and
/// `StitchPhones` in the app on the Mac the one that makes a phone known.
struct StitchOwnerChallenge: Equatable, Sendable {
    enum Purpose: String, Sendable { case allow, enroll }
    struct Named: Equatable, Sendable {
        /// What is compared.
        var id: String
        /// What is shown.
        var name: String
    }
    struct Detail: Equatable, Sendable {
        var label: String
        var value: String
    }
    /// Why the bytes are not shown and not signed. Say then that the question has to be answered at the Mac.
    struct Unreadable: Error, Equatable { var what: String }

    let purpose: Purpose
    /// Who asks. An enrolment has none: a phone is made known for every program of the group.
    let program: Named?
    let machine: Named
    /// Which phone may answer from now on, as the product names its device. Only an enrolment has one.
    let phone: Named?
    /// The key the Mac has for that phone, as `StitchPhoneIdentity.id`. Only an enrolment has one.
    let key: String?
    let ask: String
    let reason: String
    let details: [Detail]
    let expiresAt: Date
    /// What is signed, as it came.
    let bytes: Data

    var isOver: Bool { expiresAt <= .now }

    /// The signature covers this word first, so one given for something else is never an answer of the owner.
    static func signed(_ bytes: Data) -> Data { Data("stitchkit/owner-ask/v1".utf8) + [0] + bytes }

    /// Refuses what this version does not know. A field nobody shows could say something else than the screen.
    init(_ bytes: Data) throws {
        guard let said = try? JSONSerialization.jsonObject(with: bytes) as? [String: Any]
        else { throw Unreadable(what: "not an object") }
        guard said["v"] as? Int == 1 else { throw Unreadable(what: "version") }
        guard let purpose = (said["purpose"] as? String).flatMap(Purpose.init)
        else { throw Unreadable(what: "purpose") }
        let always: Set = ["v", "purpose", "machine", "ask", "nonce", "expiresAt"]
        let known = always.union(purpose == .allow ? ["program", "reason", "details", "content"] : ["phone", "key"])
        guard Set(said.keys) == known else {
            throw Unreadable(what: known.symmetricDifference(said.keys).sorted().joined(separator: ", "))
        }
        func text(_ key: String) throws -> String {
            guard let text = said[key] as? String, !text.isEmpty else { throw Unreadable(what: key) }
            return text
        }
        func pair(_ value: Any?, _ first: String, _ second: String, in key: String) throws -> (String, String) {
            guard let pair = value as? [String: String], Set(pair.keys) == [first, second],
                let one = pair[first], let two = pair[second], !one.isEmpty
            else { throw Unreadable(what: key) }
            return (one, two)
        }
        func named(_ key: String) throws -> Named {
            let (id, name) = try pair(said[key], "id", "name", in: key)
            return Named(id: id, name: name)
        }
        let time = Date.ISO8601FormatStyle(includingFractionalSeconds: true)
        guard let expiresAt = try? time.parse(text("expiresAt")) else { throw Unreadable(what: "expiresAt") }
        _ = try text("nonce")
        (self.purpose, self.expiresAt, self.bytes) = (purpose, expiresAt, bytes)
        (machine, ask) = try (named("machine"), text("ask"))
        guard purpose == .allow else {
            (program, phone, key, reason, details) = try (nil, named("phone"), text("key"), "", [])
            return
        }
        _ = try text("content")
        (program, phone, key, reason) = try (named("program"), nil, nil, text("reason"))
        guard let details = said["details"] as? [Any] else { throw Unreadable(what: "details") }
        self.details = try details.map {
            let (label, value) = try pair($0, "label", "value", in: "details")
            return Detail(label: label, value: value)
        }
    }
}

/// The public key of a phone, as both sides name it.
struct StitchPhoneIdentity: Equatable, Sendable {
    /// The point of P-256 in the form of ANSI X9.63, 65 bytes.
    let publicKey: Data

    /// SHA-256 of the key.
    var id: String { SHA256.hash(data: publicKey).map { String(format: "%02x", $0) }.joined() }

    /// `signature` is the 64 bytes `r` and `s`.
    func hasSigned(_ bytes: Data, signature: Data) -> Bool {
        guard let key = try? P256.Signing.PublicKey(x963Representation: publicKey),
            let signature = try? P256.Signing.ECDSASignature(rawRepresentation: signature)
        else { return false }
        return key.isValidSignature(signature, for: StitchOwnerChallenge.signed(bytes))
    }
}
