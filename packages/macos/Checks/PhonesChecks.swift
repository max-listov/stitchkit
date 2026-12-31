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
    }
    @MainActor
    private final class PhonesMac {
        var kept: [String: Data] = [:]
        var isBroken = false
        let machineKey = P256.Signing.PrivateKey()
        /// Runs while the finger is asked for.
        var meanwhile: (@MainActor () -> Void)?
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
                    write: { self.kept[$0] = $1 }, remove: { self.kept[$0] = nil },
                    machineKey: { self.machineKey.rawRepresentation }),
                pass: {
                    self.asked.append($0)
                    self.meanwhile?()
                    return self.finger
                },
                tell: { self.told.append($1) })
        }
    }

    static func phones() {
        readsChallenge()
        complete { await checksSignature() }
        invitesPhone()
        pinsPhone()
        complete { await allowsPhone() }
        complete { await stopsPhone() }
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
        expect(identity.id == Written.keyId, "the name of the key: \(identity.id)")
    }

    private static func checksSignature() async {
        let mac = PhonesMac()
        var phone = StitchPhones.Phone(
            id: Written.keyId, name: "Phone", device: "device-1",
            publicKey: Data(base64Encoded: Written.key) ?? Data(), added: .now)
        let phones = mac.phones()
        expect((try? phones.isGood(written)) == false, "a phone nobody allowed")
        mac.kept[phone.id] = try? JSONEncoder().encode(phone)
        expect((try? phones.isGood(written)) == false, "a phone whose key is known and that nobody allowed")
        phone.allowed = .now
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

    /// An iPhone without a Secure Enclave and a face.
    @MainActor
    private struct PhonesPhone {
        var device = "device-1"
        var key = P256.Signing.PrivateKey()
        var publicKey: Data { key.publicKey.x963Representation }
        var identity: StitchPhoneIdentity { .init(publicKey: publicKey) }

        /// Reads the QR code of the Mac, connects, and the service carries its key.
        func connect(to phones: StitchPhones) throws {
            let invitation = try phones.invite()
            try phones.pin(
                .init(id: device, name: "Phone"), publicKey: publicKey,
                seal: invitation.seal(publicKey, device: device))
        }
        func sign(_ bytes: Data) -> Data {
            (try? key.signature(for: StitchOwnerChallenge.signed(bytes)).rawRepresentation) ?? Data()
        }
        func answer(_ asked: StitchPhoneEnrolment, from mac: PhonesMac) throws -> Data {
            sign(try read(asked, from: mac).bytes)
        }
        func read(_ asked: StitchPhoneEnrolment, from mac: PhonesMac) throws -> StitchOwnerChallenge {
            try asked.read(
                from: mac.machineKey.publicKey.compressedRepresentation, device: device, key: identity)
        }
    }
    private static func trouble<T: Error>(_ work: () throws -> Void) -> T? {
        do { try work() } catch { return error as? T }
        return nil
    }
    private static func refused(_ work: () async throws -> Void) async -> StitchPhones.Trouble? {
        do { try await work() } catch { return error as? StitchPhones.Trouble }
        return nil
    }

    private static func invitesPhone() {
        let phones = PhonesMac().phones()
        guard let invitation = try? phones.invite() else { return expect(false, "invites") }
        for plain in [
            "https://example.com/pair?code=a%20b", "example://pair/abc", "https://example.com/#here=1&more",
            "https://example.com/#a%23b",
        ] {
            guard let link = URL(string: plain), let full = invitation.added(to: link) else {
                expect(false, "a link: \(plain)")
                continue
            }
            let query = URLComponents(url: full, resolvingAgainstBaseURL: false)?.percentEncodedQuery ?? ""
            expect(full.absoluteString.hasPrefix(plain) && !query.contains(StitchPhoneInvitation.field), "\(full)")
            let taken = StitchPhoneInvitation.taken(from: full)
            expect(taken.invitation == invitation && taken.link.absoluteString == plain, "back: \(taken.link)")
            let old = StitchPhoneInvitation.taken(from: link)
            expect(old.invitation == nil && old.link == link, "a link without it stays as it is")
        }
        guard let link = URL(string: "https://example.com/pair"), let full = invitation.added(to: link)
        else { return }
        let word = full.fragment ?? ""
        for other in [
            word.replacingOccurrences(of: "=1.", with: "=2."), String(word.dropLast(4)), word + ".x",
            word + "&" + word, "\(StitchPhoneInvitation.field)=", "\(StitchPhoneInvitation.field)=1..",
        ] {
            let taken = URL(string: "https://example.com/pair#\(other)").map(StitchPhoneInvitation.taken)
            expect(taken?.invitation == nil && taken?.link == link, "not read and not given on: \(other)")
        }
        expect((try? phones.invite())?.secret != invitation.secret, "a secret of its own for every QR code")
    }

    private static func pinsPhone() {
        let mac = PhonesMac()
        let phones = mac.phones()
        let phone = PhonesPhone()
        let named = StitchOwnerChallenge.Named(id: phone.device, name: "Phone")
        func pin(_ named: StitchOwnerChallenge.Named, _ key: Data, _ seal: Data) -> StitchPhones.Trouble? {
            trouble { try phones.pin(named, publicKey: key, seal: seal) }
        }
        guard let first = try? phones.invite() else { return expect(false, "invites") }
        let seal = first.seal(phone.publicKey, device: phone.device)
        phones.endInvitation()
        expect(pin(named, phone.publicKey, seal) == .notInvited, "the QR code was closed")

        guard let open = try? phones.invite() else { return expect(false, "invites again") }
        expect(pin(named, phone.publicKey, seal) == .otherSecret, "the secret of another QR code")
        let good = open.seal(phone.publicKey, device: phone.device)
        let agent = PhonesPhone()
        expect(pin(named, agent.publicKey, good) == .otherSecret, "a key put in on the way")
        expect(pin(.init(id: "device-2", name: "Phone"), phone.publicKey, good) == .otherSecret, "another device")
        let noKey = Data(repeating: 4, count: 65)
        expect(pin(named, noKey, open.seal(noKey, device: phone.device)) == .otherSecret, "no key at all")
        expect(pin(named, phone.publicKey, Data()) == .otherSecret && mac.kept.isEmpty, "no seal")
        expect(pin(named, phone.publicKey, good) == nil, "none of them used it up")
        expect(pin(named, phone.publicKey, good) == .notInvited, "good for one phone")
        let list = (try? phones.list()) ?? []
        expect(list.map(\.id) == [phone.identity.id] && list.first?.allowed == nil, "known, and not allowed")
        expect(mac.asked.isEmpty, "it asks for no finger")
    }

    private static func allowsPhone() async {
        let mac = PhonesMac()
        let phones = mac.phones()
        let (phone, other) = (PhonesPhone(), PhonesPhone(device: "device-2"))
        expect(await refused { _ = try phones.begin(for: phone.device) } == .notPinned, "it has to read a QR code")
        try? phone.connect(to: phones)
        try? other.connect(to: phones)
        expect(await refused { try phones.take(Data()) } == .notOpen, "nobody opened it")
        guard let asked = try? phones.begin(for: phone.device) else { return expect(false, "begins") }

        // On the iPhone: only the Mac of the QR code, this device and this key are signed for.
        typealias No = StitchPhoneEnrolment.Trouble
        let read = try? phone.read(asked, from: mac)
        expect(read?.phone == .init(id: "device-1", name: "Phone") && read?.machine.name == "Desk", "it reads it")
        expect(trouble { _ = try phone.read(asked, from: PhonesMac()) } == No.otherMac, "another Mac asks")
        var touched = asked
        touched.challenge = Data(
            String(decoding: asked.challenge, as: UTF8.self).replacingOccurrences(of: "Desk", with: "Lamp").utf8)
        expect(touched != asked, "other words")
        expect(trouble { _ = try phone.read(touched, from: mac) } == No.otherMac, "other words are not signed")
        var answer = asked
        answer.signature =
            (try? mac.machineKey.signature(for: StitchOwnerChallenge.signed(asked.challenge)).rawRepresentation)
            ?? Data()
        expect(trouble { _ = try phone.read(answer, from: mac) } == No.otherMac, "signed for something else")
        expect(trouble { _ = try other.read(asked, from: mac) } == No.otherPhone, "another device")
        expect(trouble { _ = try PhonesPhone().read(asked, from: mac) } == No.otherKey, "another key in its place")
        let old = String(decoding: asked.challenge, as: UTF8.self)
            .replacing(/"expiresAt":"20\d\d/, with: "\"expiresAt\":\"2001")
        let over = StitchPhoneEnrolment(
            challenge: Data(old.utf8),
            signature: (try? mac.machineKey.signature(for: StitchPhoneEnrolment.signed(Data(old.utf8)))
                .rawRepresentation) ?? Data())
        expect(trouble { _ = try phone.read(over, from: mac) } == No.over, "too old")
        let keyless = String(decoding: asked.challenge, as: UTF8.self).replacingOccurrences(of: "\"key\"", with: "\"kee\"")
        expect((try? StitchOwnerChallenge(Data(keyless.utf8))) == nil, "an enrolment says which key it means")

        // On the Mac.
        expect(await refused { _ = try await phones.allow() } == .notOpen, "a finger alone is not enough")
        expect(await refused { try phones.take(other.sign(asked.challenge)) } == .unsigned, "another phone signed")
        expect(await refused { try phones.take(phone.sign(touched.challenge)) } == .unsigned, "or something else")
        expect(mac.asked.isEmpty, "nobody was asked")
        let signature = (try? phone.answer(asked, from: mac)) ?? Data()
        expect(await refused { try phones.take(signature) } == nil, "the phone signed")
        expect(await refused { try phones.take(signature) } == .notOpen, "once")
        mac.finger = false
        let no = try? await phones.allow()
        expect(no == nil && mac.asked.count == 1, "without the finger it stays as it was")
        expect((try? phones.list().allSatisfy { $0.allowed == nil }) == true, "nobody is allowed")
        expect(await refused { _ = try await phones.allow() } == .notOpen, "and it begins anew")

        mac.finger = true
        guard let again = try? phones.begin(for: phone.device) else { return expect(false, "begins again") }
        expect(await refused { try phones.take(signature) } == .unsigned, "the signature of before")
        try? phones.take((try? phone.answer(again, from: mac)) ?? Data())
        let allowed = try? await phones.allow()
        expect(allowed?.device == "device-1" && allowed?.allowed != nil, "a face and a finger")
        expect((try? phones.list().filter { $0.allowed != nil }.map(\.device)) == ["device-1"], "and only this one")
        let words = "let the iPhone “Phone”, which just asked for your face, confirm in your place"
        expect(mac.asked.last == words, "\(mac.asked)")

        // An enrolment that was signed never allows an action.
        let enrol = StitchPhones.Check(
            id: "check-2", challenge: again.challenge.base64EncodedString(), keyId: phone.identity.id,
            signature: phone.sign(again.challenge).base64EncodedString())
        expect((try? phones.isGood(enrol)) == false, "an enrolment is no yes")
    }

    private static func stopsPhone() async {
        let mac = PhonesMac()
        let phones = mac.phones()
        let phone = PhonesPhone()
        func isAllowed() -> Bool? { try? phones.list().first.map { $0.allowed != nil } }
        @MainActor func allow(_ phone: PhonesPhone) async throws {
            try phones.take(phone.answer(phones.begin(for: phone.device), from: mac))
            _ = try await phones.allow()
        }
        try? phone.connect(to: phones)
        try? await allow(phone)
        expect(isAllowed() == true, "allowed")
        try? phones.stop(phone.identity.id)
        expect(isAllowed() == false, "stopped at once, and its key stays")
        try? await allow(phone)
        expect(isAllowed() == true && mac.asked.count == 2, "back with a face and a finger, without a QR code")

        // Whatever happens to the list while the finger is asked for wins.
        let others: [(String, @MainActor () -> Void)] = [
            ("stopped", { @MainActor in try? phones.stop(phone.identity.id) }),
            ("removed", { @MainActor in try? phones.remove(phone.identity.id) }),
            ("connected anew", { @MainActor in try? phone.connect(to: phones) }),
        ]
        for (what, work) in others {
            try? phone.connect(to: phones)
            mac.meanwhile = work
            expect(await refused { try await allow(phone) } == .notOpen, "\(what) meanwhile")
            mac.meanwhile = nil
            expect(isAllowed() != true, "\(what): not allowed")
        }

        try? phone.connect(to: phones)
        try? await allow(phone)
        try? phone.connect(to: phones)
        expect(isAllowed() == false, "a phone that connects anew asks anew")
        try? await allow(phone)
        let newer = PhonesPhone()
        try? newer.connect(to: phones)
        expect((try? phones.list().map(\.id)) == [newer.identity.id], "a new key takes the place of the old one")
        expect(isAllowed() == false, "and has to be allowed itself")
        try? phones.remove(newer.identity.id)
        expect(await refused { try await allow(newer) } == .notPinned, "a phone that was removed reads a QR code")
    }
}
