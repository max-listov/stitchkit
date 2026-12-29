#if os(iOS)
import CryptoKit
import Foundation
import LocalAuthentication
import Security

/// The key with which an iPhone answers for its owner. It is made in the Secure Enclave and never leaves it.
/// Every signature needs Face ID. There is no way around it with the passcode, and a new face in the phone
/// ends the key: the owner then makes the phone known once more.
///
///     let challenge = try StitchOwnerChallenge(bytes) // show its reason and details, whole
///     let signature = try await StitchPhoneKey.current(or: true)!.sign(challenge)
struct StitchPhoneKey: Sendable {
    enum Trouble: Error, Equatable {
        case noSecureEnclave
        /// What the owner looked at is too old: ask for a new one.
        case over
        /// The enrolment is for another phone.
        case otherPhone
        case keychain(OSStatus)
    }

    let identity: StitchPhoneIdentity
    /// Only this Secure Enclave can read it.
    private let sealed: Data

    private static var place: [CFString: Any] {
        [
            kSecClass: kSecClassGenericPassword, kSecAttrService: "stitchkit.owner-phone-key",
            kSecAttrAccount: "v1",
        ]
    }

    /// The key of this phone. With `or: true` it is made when there is none.
    static func current(or isMade: Bool = false) throws -> StitchPhoneKey? {
        var found: CFTypeRef?
        let status = SecItemCopyMatching(place.merging([kSecReturnData: true]) { $1 } as CFDictionary, &found)
        if status == errSecSuccess, let sealed = found as? Data { return try StitchPhoneKey(sealed: sealed) }
        guard status == errSecItemNotFound else { throw Trouble.keychain(status) }
        return isMade ? try make() : nil
    }

    /// Ends the key. The Macs that know it refuse this phone from then on, because nothing signs for it.
    static func remove() throws {
        let status = SecItemDelete(place as CFDictionary)
        guard status == errSecSuccess || status == errSecItemNotFound else { throw Trouble.keychain(status) }
    }

    /// Asks for Face ID and signs. `reason` stands in its window. A person who cancels is an `LAError`.
    ///
    /// `device` is what the product calls this phone, from the phone's own pairing. An enrolment for another
    /// one is not signed.
    func sign(
        _ challenge: StitchOwnerChallenge, device: String? = nil, reason: String? = nil
    ) async throws -> Data {
        guard !challenge.isOver else { throw Trouble.over }
        guard challenge.isFor(device: device) else { throw Trouble.otherPhone }
        let words =
            reason ?? (challenge.purpose == .allow ? challenge.reason : "Confirm on \(challenge.machine.name)")
        let (sealed, bytes) = (sealed, StitchOwnerChallenge.signed(challenge.bytes))
        // It holds its thread until the person has looked at the phone.
        return try await Task.detached {
            // One context for one signature, so one look at the phone never signs twice.
            let context = LAContext()
            context.localizedReason = words
            let key = try SecureEnclave.P256.Signing.PrivateKey(
                dataRepresentation: sealed, authenticationContext: context)
            return try key.signature(for: bytes).rawRepresentation
        }.value
    }

    private init(sealed: Data) throws {
        let key = try SecureEnclave.P256.Signing.PrivateKey(dataRepresentation: sealed)
        self.sealed = sealed
        identity = StitchPhoneIdentity(publicKey: key.publicKey.x963Representation)
    }

    private static func make() throws -> StitchPhoneKey {
        guard SecureEnclave.isAvailable else { throw Trouble.noSecureEnclave }
        var error: Unmanaged<CFError>?
        guard
            let access = SecAccessControlCreateWithFlags(
                nil, kSecAttrAccessibleWhenUnlockedThisDeviceOnly, [.privateKeyUsage, .biometryCurrentSet], &error)
        else {
            if let error { throw error.takeRetainedValue() }
            throw Trouble.noSecureEnclave
        }
        let key = try SecureEnclave.P256.Signing.PrivateKey(compactRepresentable: false, accessControl: access)
        let kept: [CFString: Any] = [
            kSecValueData: key.dataRepresentation, kSecAttrAccessible: kSecAttrAccessibleWhenUnlockedThisDeviceOnly,
        ]
        let status = SecItemAdd(place.merging(kept) { $1 } as CFDictionary, nil)
        guard status == errSecSuccess else { throw Trouble.keychain(status) }
        return try StitchPhoneKey(sealed: key.dataRepresentation)
    }
}
#endif
