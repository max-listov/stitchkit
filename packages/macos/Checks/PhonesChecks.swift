import CryptoKit
import Foundation

/// What a phone signed, against a list of its own: no keychain, no finger and no Secure Enclave. The first
/// signature was made in JavaScript, so it also says that both sides mean the same bytes.
extension ShellCheck {
    private enum Written {
        static let challenge = """
            eyJ2IjoxLCJwdXJwb3NlIjoiYWxsb3ciLCJwcm9ncmFtIjp7ImlkIjoiY29tLmV4YW1wbGUubWVzc2FnZXMiLCJuYW1lIjoi\
            TWVzc2FnZXMifSwibWFjaGluZSI6eyJpZCI6Im1hY2hpbmUtMSIsIm5hbWUiOiJEZXNrIn0sImFzayI6IjViMGMzZjBlLTZh\
            MzUtNGI3ZS05YTUyLTBmNmY2YjhmMWMxMSIsIm5vbmNlIjoiQndjSEJ3Y0hCd2NIQndjSEJ3Y0hCd2NIQndjSEJ3Y0hCd2NI\
            QndjSEJ3Yz0iLCJyZWFzb24iOiJzZW5kIGEgbWVzc2FnZSB0byBFeGFtcGxlIFBlcnNvbiIsImRldGFpbHMiOlt7ImxhYmVs\
            IjoiVGV4dCIsInZhbHVlIjoiR3LDvMOfZSwg4oCcbmluZeKAnSDigJMgOSA8Yj5cbnNlY29uZCBsaW5lIn1dLCJjb250ZW50\
            IjoiYWJhYmFiYWJhYmFiYWJhYmFiYWJhYmFiYWJhYmFiYWJhYmFiYWJhYmFiYWJhYmFiYWJhYmFiYWJhYmFiYWJhYiIsImV4\
            cGlyZXNBdCI6IjIwOTktMDEtMDFUMDA6MDA6MDAuMDAwWiJ9
            """
        static let key = "BO3lsWT81jlLr3hn8SPpsdvk+A61v0IHgTUf40zoOSac18eUPOhkZrqYntz0VSLke0+V2PHPTaFe1US/0hMWSaw="
        static let signature = "rw3oCPskt+UZgpX0Jis42uLuwnQLue3rOWvBgYM1suWaAEsSbk3vxr4AzEepL1dtN5G2cxxe9QsdpHRV2pV/Yw=="
        static let keyId = "e62615e8ca3b0011aab397e36e96bc59cb2600519c97f81a154b94c1fe14a81c"
        static let code = "4YTB L2GK HMAB DKVT"
    }
    @MainActor
    private final class PhonesMac {
        var kept: [String: Data] = [:]
        var isBroken = false
        var finger = true
        var asked: [String] = []
        var told: [StitchOwnerAsks.Answer] = []

        func phones(program: String = "com.example.messages", machine: String = "machine-1") -> StitchPhones {
            StitchPhones(
                group: "", program: program, machine: .init(id: machine, name: "Desk"),
                store: .init(
                    ids: { Array(self.kept.keys) },
                    read: {
                        if self.isBroken { throw StitchPhones.Trouble.keychain(-34018) }
                        return self.kept[$0]
                    },
                    write: { self.kept[$0] = $1 }, remove: { self.kept[$0] = nil }),
                pass: {
                    self.asked.append($0)
                    return self.finger
                },
                tell: { self.told.append($1) })
        }
    }

    static func phones() {
        readsChallenge()
        complete { await checksSignature() }
        complete { await allowsPhone() }
    }

    private static let written = StitchPhones.Check(
        id: "check-1", challenge: Written.challenge, keyId: Written.keyId, signature: Written.signature)

    private static func readsChallenge() {
        let bytes = Data(base64Encoded: Written.challenge) ?? Data()
        let read = try? StitchOwnerChallenge(bytes)
        expect(read?.program?.id == "com.example.messages" && read?.machine.name == "Desk", "who asks")
        expect(read?.reason == "send a message to Example Person" && read?.isOver == false, "what is asked")
        expect(read?.details == [.init(label: "Text", value: "Grüße, “nine” – 9 <b>\nsecond line")], "every letter")
        let text = String(decoding: bytes, as: UTF8.self)
        for (from, to) in [
            ("\"v\":1", "\"v\":2"), ("\"allow\"", "\"other\""), ("\"v\":1", "\"v\":1,\"more\":\"x\""),
            ("\"label\"", "\"title\""), ("\"reason\"", "\"because\""), ("2099-", "soon "),
        ] {
            let other = text.replacingOccurrences(of: from, with: to)
            expect(other != text && (try? StitchOwnerChallenge(Data(other.utf8))) == nil, "not signed: \(to)")
        }
        let identity = StitchPhoneIdentity(publicKey: Data(base64Encoded: Written.key) ?? Data())
        expect(identity.id == Written.keyId && identity.code == Written.code, "the code: \(identity.code)")
        expect(identity.isNamed(by: Written.code.lowercased().replacingOccurrences(of: " ", with: "-")), "typed")
        expect(!identity.isNamed(by: String(Written.code.dropLast())), "a part of the code is another code")
    }

    private static func checksSignature() async {
        let mac = PhonesMac()
        let phone = StitchPhones.Phone(
            id: Written.keyId, name: "Phone", device: "device-1",
            publicKey: Data(base64Encoded: Written.key) ?? Data(), added: .now)
        let phones = mac.phones()
        expect((try? phones.isGood(written)) == false, "a phone nobody allowed")
        mac.kept[phone.id] = try? JSONEncoder().encode(phone)
        expect((try? phones.isGood(written)) == true, "a signature from JavaScript")
        expect((try? mac.phones(program: "com.example.other").isGood(written)) == false, "another program")
        expect((try? mac.phones(machine: "machine-2").isGood(written)) == false, "another Mac")
        var touched = written
        touched.challenge = Data(
            String(decoding: Data(base64Encoded: written.challenge) ?? Data(), as: UTF8.self)
                .replacingOccurrences(of: "Example Person", with: "Another Person").utf8
        ).base64EncodedString()
        expect(touched != written && (try? phones.isGood(touched)) == false, "other words")

        phones.receive(written)
        await stitchSettle { mac.told.count == 1 }
        phones.receive(written)
        phones.receive(nil)
        mac.isBroken = true
        phones.receive(written)
        await stitchSettle { mac.told.count == 2 }
        expect(mac.told == [.confirmed, .failed], "a list that cannot be read refuses nobody: \(mac.told)")
        mac.isBroken = false
        try? phones.remove(phone.id)
        expect((try? phones.isGood(written)) == false, "a phone that was removed")
        expect(mac.asked.isEmpty, "a signature shows nothing at the Mac")
    }

    private static func allowsPhone() async {
        let mac = PhonesMac()
        let phones = mac.phones()
        let key = P256.Signing.PrivateKey()
        let identity = StitchPhoneIdentity(publicKey: key.publicKey.x963Representation)
        let named = StitchOwnerChallenge.Named(id: "device-1", name: "My\n\u{202E}Phone")
        func offer(_ bytes: Data, by key: P256.Signing.PrivateKey) -> StitchPhones.Offer {
            let signed = StitchOwnerChallenge.signed(bytes)
            let signature = (try? key.signature(for: signed).rawRepresentation) ?? Data()
            return .init(publicKey: key.publicKey.x963Representation, signature: signature)
        }
        func offer(_ bytes: Data) -> StitchPhones.Offer { offer(bytes, by: key) }
        func trouble(_ work: () async throws -> Void) async -> StitchPhones.Trouble? {
            do { try await work() } catch { return error as? StitchPhones.Trouble }
            return nil
        }
        expect(await trouble { try phones.take(offer(Data())) } == .notOpen, "nobody opened it")
        guard let first = try? phones.begin(for: named) else { return expect(false, "begins") }
        let read = try? StitchOwnerChallenge(first)
        expect(read?.purpose == .enroll && read?.phone == named, "the phone can read it")
        expect(read?.isFor(device: "device-1") == true, "and signs for itself")
        expect(read?.isFor(device: "device-2") == false && read?.isFor(device: nil) == false, "and for no other")
        let nameless = String(decoding: first, as: UTF8.self).replacingOccurrences(of: "\"phone\"", with: "\"who\"")
        expect((try? StitchOwnerChallenge(Data(nameless.utf8))) == nil, "an enrolment says whose it is")
        expect(await trouble { try phones.take(offer(Data("other".utf8))) } == .unsigned, "signed something else")
        let foreign = String(decoding: first, as: UTF8.self).replacingOccurrences(of: "device-1", with: "device-2")
        expect((try? StitchOwnerChallenge(Data(foreign.utf8)))?.phone?.id == "device-2", "the same for another phone")
        expect(await trouble { try phones.take(offer(Data(foreign.utf8))) } == .unsigned, "and its answer is refused")
        expect(await trouble { _ = try await phones.allow(typed: identity.code) } == .notOpen, "nothing to allow")
        expect(mac.kept.isEmpty && mac.asked.isEmpty, "nobody was asked, and nothing is in the list")
        try? phones.take(offer(first))
        expect(await trouble { try phones.take(offer(first)) } == .notOpen, "the first answer counts")
        expect(await trouble { _ = try await phones.allow(typed: "AAAA AAAA AAAA AAAA") } == .otherCode, "one try")
        expect(await trouble { _ = try await phones.allow(typed: identity.code) } == .notOpen, "and no other")
        expect(mac.kept.isEmpty && mac.asked.isEmpty, "nothing was asked or kept")

        for isAllowed in [false, true] {
            mac.finger = isAllowed
            guard let bytes = try? phones.begin(for: named) else { return expect(false, "begins again") }
            try? phones.take(offer(bytes))
            let phone = try? await phones.allow(typed: identity.code)
            expect((phone != nil) == isAllowed && mac.kept.count == (isAllowed ? 1 : 0), "only with the finger")
        }
        expect(mac.asked.last == "let the iPhone “MyPhone” confirm in your place", "\(mac.asked)")
        expect((try? phones.list().map(\.id)) == [identity.id], "it is in the list")
        expect((try? phones.list().map(\.device)) == ["device-1"], "under the device that was signed")

        let (newer, other) = (P256.Signing.PrivateKey(), P256.Signing.PrivateKey())
        for (key, device) in [(newer, "device-1"), (other, "device-2")] {
            guard let bytes = try? phones.begin(for: .init(id: device, name: "Phone")) else { return }
            let answer = offer(bytes, by: key)
            try? phones.take(answer)
            _ = try? await phones.allow(typed: StitchPhoneIdentity(publicKey: answer.publicKey).code)
        }
        let kept = [newer, other].map { StitchPhoneIdentity(publicKey: $0.publicKey.x963Representation).id }
        expect((try? phones.list().map(\.id)) == kept, "a new key takes the place of the old one of its device")
        // An enrolment that was signed never allows an action.
        guard let bytes = try? phones.begin(for: named) else { return }
        let enrol = StitchPhones.Check(
            id: "check-2", challenge: bytes.base64EncodedString(), keyId: kept[0],
            signature: offer(bytes, by: newer).signature.base64EncodedString())
        expect((try? phones.isGood(enrol)) == false, "an enrolment is no yes")
    }
}
