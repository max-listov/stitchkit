---
title: "ADR 0423 — The owner answers from a phone, and the app on the Mac checks it"
description: "A phone signs the bytes it shows after Face ID, the app on the Mac checks them against a list in the keychain of the team, and the service burns the challenge before it acts."
type: decision
status: accepted
amendedBy: ["0441"]
created: 2026-12-28
updated: 2026-12-28
---

# ADR 0423 — The owner answers from a phone, and the app on the Mac checks it

**Relations:** Serves **I8**. Stands on [ADR 0408](0408-the-owner-answers-inside-the-call-that-asked.md): the app at its place stays the only one that says yes.

## Context

An owner who is away from the Mac sees the question of a program on the phone and cannot allow it: the proof is Touch ID at the Mac. The answer of the phone travels through a relay and through other programs, and an agent on the Mac can write to the socket of the service and to every file of the user. A yes that any of them can write is worth nothing.

## Decision

1. **The phone signs what it shows.** The service makes a challenge of exact bytes: program, machine, words, a digest of what will be carried out, 32 random bytes and a deadline. The phone reads the words out of those bytes, asks for Face ID and signs them. Nobody on the way reads and writes them anew. A field the phone does not know is a refusal.
2. **The app checks, and the service does not.** The signature goes to the app on the stream of ADR 0408 and comes back as its answer. The list of phones lies where only an app of the team can open it, so the service could not read it anyway. One way to a yes stays one way.
3. **A challenge is for one action and lives two minutes,** in memory. It is made when the person opens the question, because the question may be hours old. A good signature burns it before the action starts. So do a no, an answer at the Mac, a new challenge and what has changed in the question. Three bad signatures burn it too.
4. **The caller gives the question again with the signature.** The service sees by it that the words and the content are still the same, and answers `changed` otherwise.
5. **The key of the phone is in its Secure Enclave,** with Face ID for every signature, without the passcode, and it ends when another face is added.
6. **The list of phones is in the data protection keychain,** in an access group of the team. Apple opens such a group only to an app with a provisioning profile ([TN3125](https://developer.apple.com/documentation/technotes/tn3125-inside-code-signing-provisioning-profiles)), so `buildMacosApp` takes one, and refuses the entitlement without it.
7. **A phone is made known by its key and a finger.** The app names the phone in the bytes it gives, and a phone signs only those that name it. The phone shows 80 bits of the digest of its key, the owner types them at the Mac, the app compares and asks for Touch ID. (amended by [ADR 0441](0441-a-phone-is-allowed-with-a-face-and-a-finger.md): the key is known from the QR code, nobody types a code, and a face and a finger give the right.) The list keeps the name and the device out of the signed bytes. Removing a phone asks nobody: it only takes a right away.

## Consequences

- **The limit is that of Touch ID.** Whoever can sign with the certificate of the developer on this Mac can build an app that passes for the real one, and answers for the owner in both ways. A product says so where the owner turns the phone on.
- A program whose data an agent can use directly is not protected by a question, however it is answered.
- The app needs a profile of Apple for its bundle identifier. An app without one keeps Touch ID and has no phones.
- What a product leaves out of `details` the owner does not see. The account, who gets it and every attachment belong there.

- An agent can change what a service says about its devices, so that the key of a phone removed elsewhere stays on this Mac. It is of no use without that phone and the face of its owner, and the app shows it in its list.

## Rejected

- **The name and the device in the answer of the phone.** Nothing protects them there, and the name stands in the question of Touch ID.
- **A file with the allowed keys.** Every process of the user can write it.
- **The older keychain with its access lists.** The documents of Apple do not say that an entry is safe from being deleted and put there anew by another program.
- **Six digits agreed on by both sides.** Whoever stands between them can start the exchange again until the digits match. A code that depends on the key alone gives nothing to repeat.
- **A key identifier inside the signed bytes.** The signature is checked with that key already.
