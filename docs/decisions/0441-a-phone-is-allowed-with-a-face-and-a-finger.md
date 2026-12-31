---
title: "ADR 0441 — A phone is allowed with a face and a finger"
description: "The QR code that connects a phone carries a secret of the app on the Mac, so the app knows the key of the phone that read it. The right to answer for the owner is then given by Face ID on the phone and Touch ID on the Mac, at once or later with one button, and no code is typed."
type: decision
status: accepted
amends: ["0423"]
created: 2026-12-31
updated: 2026-12-31
---

# ADR 0441 — A phone is allowed with a face and a finger

**Relations:** Amends [ADR 0423](0423-the-owner-answers-from-a-phone.md), whose seventh decision had the owner type a code. Serves **I8**.

## Context

The app on the Mac trusts nothing the service says, and the key of a phone reaches it through that service. ADR 0423 closed the gap with 16 characters that the owner reads on the phone and types at the Mac. The owner of a product refused that: a person who has just pointed the camera at the screen and shown the face should not have to copy letters.

The camera is already a way from the Mac to the phone that no service carries. It was used for the address only.

## Decision

1. **The app adds a secret to the link in the QR code,** 16 random bytes that are held in memory while the code is shown and are good for one phone. Its own public key stands beside it. Both are in the fragment of the link, which is not sent to a server, and the phone takes them out before it gives the link on.
2. **The phone seals its public key with that secret.** The seal is an HMAC over the device and the key, so what the service carries fits no other key and no other device. A wrong seal does not use the secret up: otherwise any program could end the invitation by sending one.
3. **A key that is known allows nothing.** The list keeps when a phone was allowed. A device that connects again, with the same key too, is asked again.
4. **The right is given by both sides.** The app signs a request that names the device and the key it has. The phone checks that signature against the key from the QR code, and that its own key is the one named, before it asks for the face. The app checks the signature of the phone and asks for the finger. Whatever happens to the list while the finger is asked for wins.
5. **The key of the Mac is one for the group of apps,** in the keychain of ADR 0423. The word that is signed is another one than for an answer of the owner, so neither passes for the other.
6. **Turning a phone off keeps its key.** Face and finger give the right back without a QR code. Disconnecting the device deletes it.

## Consequences

- **A program that records the screen can read the QR code before the phone does.** It gets its own key allowed only if it also stands in for the service, and if the owner lays a finger down although the iPhone asked for no face. The typed code was stronger here, because it came from the phone itself. That is the price of a way without typing. The question of Touch ID says therefore that the phone has just asked for the face, and a product says the same in its window.
- The limit of ADR 0423 stays: whoever can sign with the certificate of the developer on this Mac answers for the owner.
- Phones that were allowed with a code have to read a QR code once: they do not know the key of the Mac.

## Rejected

- **No key of the Mac.** The phone would sign whatever names its key. A false service then shows the owner a real question for the face and has another key allowed, and nothing on either screen differs.
- **A digest of that key in the QR code.** The key itself is one byte longer and need not travel a second way.
- **The code as a second way.** Two ways to one right are guarded as well as the weaker one, and the owner would be asked to type again.
- **A number shown on both screens to compare.** It is typing without the keyboard: people confirm without looking.
