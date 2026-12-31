import CryptoKit
import Foundation
import LocalAuthentication
import Security

/// The phones that may answer for the owner on this Mac, and the check of what they signed. The list is in the
/// keychain that macOS opens only to apps of one developer, so another program of the same user can neither
/// read nor change it. The app needs the entitlement `keychain-access-groups` and a provisioning profile that
/// allows it: `signing.provisioningProfilePath` of `buildMacosApp`.
///
/// Whoever can sign with the certificate of the developer can build an app that opens the list. Touch ID has
/// the same limit: say so where the owner turns the phone on.
///
///     let phones = StitchPhones(
///         group: "A1B2C3D4E5.com.example.phones", program: Bundle.main.bundleIdentifier!, machine: machine
///     ) { check, answer in
///         _ = try await client.ownerAsks.answer(
///             input: .init(id: check.id, answer: .init(rawValue: answer.rawValue)))
///     }
///     phones.receive(state.phone.map { .init(id: $0.id, challenge: $0.challenge, keyId: $0.keyId, signature: $0.signature) })
@MainActor
final class StitchPhones {
    struct Phone: Codable, Equatable, Identifiable, Sendable {
        /// SHA-256 of the key.
        var id: String
        var name: String
        /// What the product calls the device, to see later that it was removed.
        var device: String
        var publicKey: Data
        var added: Date
        /// Since when it may answer for the owner; nil: its key is known, and it may not.
        var allowed: Date?
    }
    /// A signature the service wants to have checked. The bytes are base64, as they came.
    struct Check: Equatable, Sendable {
        var id: String
        var challenge: String
        var keyId: String
        var signature: String
    }
    enum Trouble: Error, Equatable {
        /// No QR code is open here, or a phone has used it.
        case notInvited
        /// Whoever sent this key has not read the QR code that is open now.
        case otherSecret
        /// The key of this device is not known here: it has to read a QR code.
        case notPinned
        /// Nobody opened the enrolment here, it is over, or it was used.
        case notOpen
        /// It is not the signature of the phone whose key is known.
        case unsigned
        case keychain(OSStatus)
    }

    /// Where the list is kept. A check gives one of its own.
    struct Store {
        var ids: @MainActor () throws -> [String]
        var read: @MainActor (String) throws -> Data?
        var write: @MainActor (String, Data) throws -> Void
        var remove: @MainActor (String) throws -> Void
        /// The key with which the Mac signs an enrolment, 32 bytes. It is made the first time and then stays.
        var machineKey: @MainActor () throws -> Data
    }

    private struct Enrolment {
        var phone: Phone
        var bytes: Data
        var until: ContinuousClock.Instant
        var isSigned = false
    }

    private let program: String
    private let machine: StitchOwnerChallenge.Named
    private let store: Store
    private let pass: @MainActor (String) async throws -> Bool
    private let tell: @MainActor (Check, StitchOwnerAsks.Answer) async throws -> Void
    private var invitation: StitchPhoneInvitation?
    private var enrolment: Enrolment?
    /// Counts what was done to the list, for a finger that is asked for meanwhile.
    private var changes = 0
    private var current: String?

    /// `pass` asks for the finger. It is there for a check.
    init(
        group: String, program: String, machine: StitchOwnerChallenge.Named, store: Store? = nil,
        pass: @escaping @MainActor (String) async throws -> Bool = StitchPhones.finger,
        tell: @escaping @MainActor (Check, StitchOwnerAsks.Answer) async throws -> Void
    ) {
        (self.program, self.machine, self.store) = (program, machine, store ?? .keychain(group: group))
        (self.pass, self.tell) = (pass, tell)
    }

    // MARK: What a phone signed

    /// The signature that has to be checked, or nil. The person at the Mac sees nothing of it.
    func receive(_ check: Check?) {
        guard let check else { return current = nil }
        guard check.id != current else { return }
        current = check.id
        Task {
            let answer: StitchOwnerAsks.Answer
            do { answer = try isGood(check) ? .confirmed : .declined } catch { answer = .failed }
            // The line was lost: the service still has the check, and says so on the next one.
            do { try await tell(check, answer) } catch where current == check.id { current = nil } catch {}
        }
    }

    /// Whether a phone of the list signed this challenge, for this program on this Mac, in time. The list is
    /// read every time, so a phone that was removed is refused from that moment.
    func isGood(_ check: Check) throws -> Bool {
        guard let bytes = Data(base64Encoded: check.challenge),
            let signature = Data(base64Encoded: check.signature),
            let challenge = try? StitchOwnerChallenge(bytes), challenge.purpose == .allow,
            challenge.program?.id == program, challenge.machine.id == machine.id, !challenge.isOver,
            let phone = try phone(check.keyId), phone.allowed != nil
        else { return false }
        return StitchPhoneIdentity(publicKey: phone.publicKey).hasSigned(bytes, signature: signature)
    }

    // MARK: The list

    func list() throws -> [Phone] { try store.ids().compactMap(phone).sorted { $0.added < $1.added } }

    /// Takes the right away at once and keeps the key, so a face and a finger give it back. It asks nobody: a
    /// phone that is lost cannot wait for a finger.
    func stop(_ id: Phone.ID) throws {
        changed()
        guard var phone = try phone(id) else { return }
        phone.allowed = nil
        try write(phone)
    }

    /// Forgets the phone, when the product removes it. It has to read a QR code to come back.
    func remove(_ id: Phone.ID) throws {
        changed()
        try store.remove(id)
    }

    // MARK: Its key, with the QR code

    /// What belongs into the QR code that the app shows now. It is good for one phone, and until
    /// `endInvitation`; a new one ends the one before. The link with it is a secret: draw it, and neither copy it,
    /// write it to a log nor give it to VoiceOver as the words of the picture.
    func invite() throws -> StitchPhoneInvitation {
        let secret = SymmetricKey(size: .bits128).withUnsafeBytes { Data($0) }
        let mac = try machineKey().publicKey.compressedRepresentation
        guard let made = StitchPhoneInvitation(secret: secret, mac: mac)
        else { throw Trouble.keychain(errSecInvalidKeyRef) }
        invitation = made
        return made
    }

    /// The QR code is not shown any more.
    func endInvitation() { invitation = nil }

    /// Keeps the key of a phone that has read the QR code. This allows nothing yet, also when the device was
    /// allowed before. `seal` is `StitchPhoneInvitation.seal` of the phone.
    @discardableResult
    func pin(_ named: StitchOwnerChallenge.Named, publicKey: Data, seal: Data) throws -> Phone {
        guard let invitation else { throw Trouble.notInvited }
        guard invitation.hasSealed(publicKey, device: named.id, seal: seal),
            (try? P256.Signing.PublicKey(x963Representation: publicKey)) != nil
        else { throw Trouble.otherSecret }
        self.invitation = nil
        changed()
        let phone = Phone(
            id: StitchPhoneIdentity(publicKey: publicKey).id, name: named.name, device: named.id,
            publicKey: publicKey, added: .now)
        try write(phone)
        for older in try list() where older.device == phone.device && older.id != phone.id {
            try store.remove(older.id)
        }
        return phone
    }

    // MARK: Its right, with a face and a finger

    /// Opens an enrolment of this device for two minutes and gives what the phone signs. Only the owner starts
    /// one, in the app. A new one ends the one before.
    ///
    /// It names the device and the key this Mac has for it, and is signed here. A phone signs it only when both
    /// are its own, so an owner whose iPhone asks for no face sees that another one is in its place.
    func begin(for device: String) throws -> StitchPhoneEnrolment {
        guard let phone = try list().first(where: { $0.device == device }) else { throw Trouble.notPinned }
        let nonce = SymmetricKey(size: .bits256).withUnsafeBytes { Data($0) }
        let bytes = try JSONSerialization.data(
            withJSONObject: [
                "v": 1, "purpose": StitchOwnerChallenge.Purpose.enroll.rawValue,
                "machine": ["id": machine.id, "name": machine.name],
                "phone": ["id": phone.device, "name": phone.name], "key": phone.id,
                "ask": UUID().uuidString.lowercased(), "nonce": nonce.base64EncodedString(),
                "expiresAt": Date.ISO8601FormatStyle(includingFractionalSeconds: true)
                    .format(.now.addingTimeInterval(120)),
            ] as [String: Any])
        let signature = try machineKey().signature(for: StitchPhoneEnrolment.signed(bytes)).rawRepresentation
        enrolment = Enrolment(phone: phone, bytes: bytes, until: .now + .seconds(120))
        return StitchPhoneEnrolment(challenge: bytes, signature: signature)
    }

    /// Ends the enrolment, for a window that closes.
    func cancel() { enrolment = nil }

    /// What the phone signed after Face ID, 64 bytes. Nothing is allowed by it yet.
    func take(_ signature: Data) throws {
        guard let open = enrolment, .now < open.until, !open.isSigned else { throw Trouble.notOpen }
        guard StitchPhoneIdentity(publicKey: open.phone.publicKey).hasSigned(open.bytes, signature: signature)
        else { throw Trouble.unsigned }
        enrolment?.isSigned = true
    }

    /// The owner lays a finger on the Mac, and the phone may answer from then on. Returns nil when the owner
    /// said no.
    func allow() async throws -> Phone? {
        guard let open = enrolment, .now < open.until, open.isSigned else { throw Trouble.notOpen }
        enrolment = nil
        let before = changes
        // A program can click its way here and may have read the QR code from the screen. The finger of the owner
        // stops it, and the owner knows by these words what has to have happened before.
        let words = "let the iPhone “\(Self.plain(open.phone.name))”, which just asked for your face, confirm in your place"
        guard try await pass(words) else { return nil }
        // Stopped, removed or connected anew while the finger was asked for.
        guard before == changes, var phone = try phone(open.phone.id) else { throw Trouble.notOpen }
        phone.allowed = .now
        try write(phone)
        return phone
    }

    private func changed() {
        changes += 1
        enrolment = nil
    }
    private func write(_ phone: Phone) throws { try store.write(phone.id, JSONEncoder().encode(phone)) }
    private func machineKey() throws -> P256.Signing.PrivateKey {
        try P256.Signing.PrivateKey(rawRepresentation: store.machineKey())
    }

    /// Touch ID and nothing else: the password of the Mac may be known to a program.
    static func finger(reason: String) async throws -> Bool {
        do {
            return try await LAContext()
                .evaluatePolicy(.deviceOwnerAuthenticationWithBiometrics, localizedReason: reason)
        } catch let error as LAError where [.userCancel, .appCancel, .systemCancel].contains(error.code) {
            return false
        }
    }

    /// The name comes from outside the app. It stays short, on one line and in its own direction.
    private static func plain(_ name: String) -> String {
        let marks: Set<UInt32> = Set(0x202A...0x202E).union(0x2066...0x2069)
        let kept = name.unicodeScalars.filter { !marks.contains($0.value) && !CharacterSet.controlCharacters.contains($0) }
        return String(kept.prefix(60))
    }

    private func phone(_ id: Phone.ID) throws -> Phone? {
        guard let data = try store.read(id), let phone = try? JSONDecoder().decode(Phone.self, from: data),
            phone.id == id, StitchPhoneIdentity(publicKey: phone.publicKey).id == id
        else { return nil }
        return phone
    }
}

extension StitchPhones.Store {
    /// The data protection keychain of this Mac: not in iCloud, and open after the first login.
    @MainActor static func keychain(group: String) -> Self {
        let place: [CFString: Any] = [
            kSecClass: kSecClassGenericPassword, kSecAttrService: "stitchkit.owner-phones",
            kSecAttrAccessGroup: group, kSecUseDataProtectionKeychain: true, kSecAttrSynchronizable: false,
        ]
        func query(_ more: [CFString: Any]) -> CFDictionary { place.merging(more) { $1 } as CFDictionary }
        func passed(_ status: OSStatus) throws -> Bool {
            if status == errSecItemNotFound { return false }
            guard status == errSecSuccess else { throw StitchPhones.Trouble.keychain(status) }
            return true
        }
        return Self(
            ids: {
                var found: CFTypeRef?
                let all = query([kSecMatchLimit: kSecMatchLimitAll, kSecReturnAttributes: true])
                guard try passed(SecItemCopyMatching(all, &found)) else { return [] }
                return (found as? [[CFString: Any]] ?? []).compactMap { $0[kSecAttrAccount] as? String }
            },
            read: { id in
                var found: CFTypeRef?
                let one = query([kSecAttrAccount: id, kSecReturnData: true])
                return try passed(SecItemCopyMatching(one, &found)) ? found as? Data : nil
            },
            write: { id, data in
                _ = try passed(SecItemDelete(query([kSecAttrAccount: id])))
                let kept: [CFString: Any] = [
                    kSecAttrAccount: id, kSecValueData: data,
                    kSecAttrAccessible: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly,
                ]
                _ = try passed(SecItemAdd(query(kept), nil))
            },
            remove: { id in _ = try passed(SecItemDelete(query([kSecAttrAccount: id]))) },
            machineKey: {
                // A service of its own: it is no phone of the list.
                let own: [CFString: Any] = [kSecAttrService: "stitchkit.owner-phones.mac", kSecAttrAccount: "v1"]
                @MainActor func kept() throws -> Data? {
                    var found: CFTypeRef?
                    let one = query(own.merging([kSecReturnData: true]) { $1 })
                    return try passed(SecItemCopyMatching(one, &found)) ? found as? Data : nil
                }
                if let key = try kept() { return key }
                let made = P256.Signing.PrivateKey().rawRepresentation
                let new = own.merging([
                    kSecValueData: made, kSecAttrAccessible: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly,
                ]) { $1 }
                let status = SecItemAdd(query(new), nil)
                // Another app of the group was faster, and its key is the one.
                if status == errSecDuplicateItem, let key = try kept() { return key }
                _ = try passed(status)
                return made
            })
    }
}
