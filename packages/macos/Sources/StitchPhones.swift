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
    }
    /// A signature the service wants to have checked. The bytes are base64, as they came.
    struct Check: Equatable, Sendable {
        var id: String
        var challenge: String
        var keyId: String
        var signature: String
    }
    /// What a phone answers to the bytes of `begin`. Its name and its device are in those bytes: beside them
    /// nothing would protect either.
    struct Offer: Equatable, Sendable {
        var publicKey: Data
        var signature: Data
    }
    enum Trouble: Error, Equatable {
        /// Nobody opened the enrolment here, it is over, or it was used.
        case notOpen
        /// The key and the signature do not belong together.
        case unsigned
        /// The code is not the one of the phone that answered. The enrolment is over.
        case otherCode
        case keychain(OSStatus)
    }

    /// Where the list is kept. A check gives one of its own.
    struct Store {
        var ids: @MainActor () throws -> [String]
        var read: @MainActor (String) throws -> Data?
        var write: @MainActor (String, Data) throws -> Void
        var remove: @MainActor (String) throws -> Void
    }

    private struct Enrolment {
        var phone: StitchOwnerChallenge.Named
        var bytes: Data
        var until: ContinuousClock.Instant
        var offer: Offer?
    }

    private let program: String
    private let machine: StitchOwnerChallenge.Named
    private let store: Store
    private let pass: @MainActor (String) async throws -> Bool
    private let tell: @MainActor (Check, StitchOwnerAsks.Answer) async throws -> Void
    private var enrolment: Enrolment?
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
            let phone = try phone(check.keyId)
        else { return false }
        return StitchPhoneIdentity(publicKey: phone.publicKey).hasSigned(bytes, signature: signature)
    }

    // MARK: The list

    func list() throws -> [Phone] { try store.ids().compactMap(phone).sorted { $0.added < $1.added } }

    /// Takes the right away at once. It asks nobody: a lost phone cannot wait for a finger.
    func remove(_ id: Phone.ID) throws { try store.remove(id) }

    /// Opens an enrolment of this phone for two minutes and gives the bytes the phone signs. Only the owner
    /// starts one, in the settings of the app. A new one ends the one before.
    ///
    /// The phone compares `phone.id` with what it calls itself and signs for no other, so a list that somebody
    /// changed cannot put a key under the name of another device.
    func begin(for phone: StitchOwnerChallenge.Named) throws -> Data {
        let nonce = SymmetricKey(size: .bits256).withUnsafeBytes { Data($0) }
        let bytes = try JSONSerialization.data(
            withJSONObject: [
                "v": 1, "purpose": StitchOwnerChallenge.Purpose.enroll.rawValue,
                "machine": ["id": machine.id, "name": machine.name],
                "phone": ["id": phone.id, "name": phone.name], "ask": UUID().uuidString.lowercased(),
                "nonce": nonce.base64EncodedString(),
                "expiresAt": Date.ISO8601FormatStyle(includingFractionalSeconds: true)
                    .format(.now.addingTimeInterval(120)),
            ] as [String: Any])
        enrolment = Enrolment(phone: phone, bytes: bytes, until: .now + .seconds(120))
        return bytes
    }

    /// Ends the enrolment, for a window that closes.
    func cancel() { enrolment = nil }

    /// What came from the phone. The first answer counts, and nothing is allowed by it yet.
    func take(_ offer: Offer) throws {
        guard let open = enrolment, .now < open.until, open.offer == nil else { throw Trouble.notOpen }
        guard StitchPhoneIdentity(publicKey: offer.publicKey).hasSigned(open.bytes, signature: offer.signature)
        else { throw Trouble.unsigned }
        enrolment?.offer = offer
    }

    /// The owner typed the code the phone shows, and lays a finger on the Mac. One try: a wrong code ends the
    /// enrolment. Returns nil when the owner said no. A key the same device had before is gone then.
    func allow(typed code: String) async throws -> Phone? {
        guard let open = enrolment, .now < open.until, let offer = open.offer else { throw Trouble.notOpen }
        enrolment = nil
        let identity = StitchPhoneIdentity(publicKey: offer.publicKey)
        guard identity.isNamed(by: code) else { throw Trouble.otherCode }
        // The words are like those of no other question: a program can click its way here, and only the finger
        // of the owner stops it.
        guard try await pass("let the iPhone “\(Self.plain(open.phone.name))” confirm in your place") else { return nil }
        let phone = Phone(
            id: identity.id, name: open.phone.name, device: open.phone.id, publicKey: offer.publicKey, added: .now)
        for older in try list() where older.device == phone.device { try store.remove(older.id) }
        try store.write(phone.id, JSONEncoder().encode(phone))
        return phone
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
            remove: { id in _ = try passed(SecItemDelete(query([kSecAttrAccount: id]))) })
    }
}
