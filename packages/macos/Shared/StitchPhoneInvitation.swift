import CryptoKit
import Foundation

/// What the app on the Mac adds to the link in its QR code, so that it knows the key of the phone that read it.
/// The link comes from a service, and the way back goes through it: neither may see this. It goes from the
/// screen of the Mac to the camera of the phone and nowhere else.
///
///     // On the Mac
///     let link = try phones.invite().added(to: link)
///     // On the iPhone
///     let (link, invitation) = StitchPhoneInvitation.taken(from: scanned)
struct StitchPhoneInvitation: Equatable, Sendable {
    /// 16 random bytes, for one phone and as long as the QR code is open.
    let secret: Data
    /// The public key of the app on the Mac, 33 bytes. The phone keeps it and signs an enrolment of no other.
    let mac: Data

    /// It stands in the fragment of the link, which a browser does not send to a server.
    static let field = "stitchkit-phone"

    init?(secret: Data, mac: Data) {
        guard secret.count == 16, (try? P256.Signing.PublicKey(compressedRepresentation: mac)) != nil
        else { return nil }
        (self.secret, self.mac) = (secret, mac)
    }

    func added(to link: URL) -> URL? {
        guard var parts = URLComponents(url: link, resolvingAgainstBaseURL: false) else { return nil }
        let word = "\(Self.field)=1.\(Self.text(secret)).\(Self.text(mac))"
        let kept = parts.percentEncodedFragment.map { $0.isEmpty ? "" : "\($0)&" } ?? ""
        parts.percentEncodedFragment = kept + word
        return parts.url
    }

    /// The link as the service made it, and the invitation. Give only that link on. There is no invitation in
    /// the QR code of an app that knows nothing of it, or knows a newer form.
    static func taken(from link: URL) -> (link: URL, invitation: StitchPhoneInvitation?) {
        guard var parts = URLComponents(url: link, resolvingAgainstBaseURL: false),
            let fragment = parts.percentEncodedFragment
        else { return (link, nil) }
        let words = fragment.split(separator: "&", omittingEmptySubsequences: false)
        let (own, others) = (
            words.filter { $0.hasPrefix("\(field)=") }, words.filter { !$0.hasPrefix("\(field)=") })
        guard !own.isEmpty else { return (link, nil) }
        parts.percentEncodedFragment = others.isEmpty ? nil : others.joined(separator: "&")
        // A link that cannot be written without it is not given on.
        guard let plain = parts.url else { return (URL(fileURLWithPath: "/"), nil) }
        // Two of them: somebody else has added one.
        guard own.count == 1 else { return (plain, nil) }
        let said = own[0].dropFirst(field.count + 1).split(separator: ".", omittingEmptySubsequences: false)
        guard said.count == 3, said[0] == "1", let secret = data(said[1]), let mac = data(said[2])
        else { return (plain, nil) }
        return (plain, StitchPhoneInvitation(secret: secret, mac: mac))
    }

    /// What the phone gives back beside its public key, 32 bytes: only who read the QR code can make it, and
    /// it fits no other key and no other device.
    func seal(_ publicKey: Data, device: String) -> Data {
        Data(HMAC<SHA256>.authenticationCode(for: Self.sealed(publicKey, device), using: .init(data: secret)))
    }

    func hasSealed(_ publicKey: Data, device: String, seal: Data) -> Bool {
        HMAC<SHA256>.isValidAuthenticationCode(
            seal, authenticating: Self.sealed(publicKey, device), using: .init(data: secret))
    }

    /// The key is last and has one length, so no other device and key make the same bytes.
    private static func sealed(_ publicKey: Data, _ device: String) -> Data {
        Data("stitchkit/phone-key/v1".utf8) + [0] + Data(device.utf8) + [0] + publicKey
    }

    private static func text(_ data: Data) -> String {
        data.base64EncodedString().replacingOccurrences(of: "+", with: "-")
            .replacingOccurrences(of: "/", with: "_").replacingOccurrences(of: "=", with: "")
    }
    private static func data(_ text: Substring) -> Data? {
        let plain = text.replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/")
        return Data(base64Encoded: plain + String(repeating: "=", count: (4 - plain.count % 4) % 4))
    }
}

/// What the app on the Mac asks a phone to sign before it may answer for the owner. The Mac has signed it
/// itself, with the key whose public half stood in the QR code.
struct StitchPhoneEnrolment: Equatable, Sendable {
    enum Trouble: Error, Equatable {
        /// Older than two minutes: the owner begins once more at the Mac.
        case over
        /// It is not from the Mac whose QR code this phone read.
        case otherMac
        /// The Mac means another device.
        case otherPhone
        /// The Mac has the key of somebody else under the name of this phone: another one has read the QR code
        /// and answered in its place. Say so, and that the owner takes this phone off the list of the Mac.
        case otherKey
    }

    /// The bytes that both sign.
    var challenge: Data
    /// The Mac's, 64 bytes.
    var signature: Data

    /// Another word than for an answer of the owner, so neither ever passes for the other.
    static func signed(_ challenge: Data) -> Data { Data("stitchkit/phone-enroll/v1".utf8) + [0] + challenge }

    /// What the phone shows, once it is sure who asks and that its own key is meant. `mac` is from the
    /// invitation, `device` from the phone's own pairing.
    func read(from mac: Data, device: String, key: StitchPhoneIdentity) throws -> StitchOwnerChallenge {
        guard let mac = try? P256.Signing.PublicKey(compressedRepresentation: mac),
            let signature = try? P256.Signing.ECDSASignature(rawRepresentation: signature),
            mac.isValidSignature(signature, for: Self.signed(challenge))
        else { throw Trouble.otherMac }
        let said = try StitchOwnerChallenge(challenge)
        guard said.purpose == .enroll, said.phone?.id == device else { throw Trouble.otherPhone }
        guard said.key == key.id else { throw Trouble.otherKey }
        guard !said.isOver else { throw Trouble.over }
        return said
    }
}
