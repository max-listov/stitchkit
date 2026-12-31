# Upgrading stitchkit-macos

## Released migration: 0.3.0

### a-phone-without-a-code

**Who must act:** apps that use `StitchPhones` on the Mac or `StitchPhoneKey` on an iPhone.

1. Put the invitation into the QR code, for as long as its window is open:

   ```swift
   let shown = try phones.invite().added(to: link)
   // when the window closes
   phones.endInvitation()
   ```

2. On the iPhone take it out again before the link goes anywhere. Keep `invitation.mac` with the pairing, and send the
   public key and the seal once the phone is connected:

   ```swift
   let (link, invitation) = StitchPhoneInvitation.taken(from: scanned)
   let seal = invitation?.seal(key.identity.publicKey, device: myDeviceId)
   ```

3. Let the service carry `publicKey` and `seal` to the app, and call `phones.pin(named, publicKey:, seal:)` there.
4. Replace the typed code:

   ```swift
   // Before
   let bytes = try phones.begin(for: named)
   try phones.take(.init(publicKey: publicKey, signature: signature))
   let phone = try await phones.allow(typed: code)

   // After
   let enrolment = try phones.begin(for: named.id) // its `challenge` and `signature` go to the phone
   try phones.take(signature)
   let phone = try await phones.allow()
   ```

5. On the iPhone an enrolment goes to `key.enrol(enrolment, mac: mac, device: myDeviceId)`, and a question of a program
   to `key.sign(challenge)`, without a device. Delete the screen with `identity.code`.
6. Call `phones.stop(id)` where the owner turns the phone off, and `phones.remove(id)` only where the device is
   disconnected. Look at `allowed` of a phone in `list()` before you show it as one that may answer.
7. Tell the owner of a phone that was allowed before to connect it with a QR code once more. Until then `begin` throws
   `notPinned`, or the phone refuses with `otherMac`, and its answers are refused.

## Released migration: 0.2.0

### open-for-whom

**Who must act:** apps that set `open` of `StitchApp`, or that call `StitchApp.showInDock()` while they start.

1. Take the argument of `open`, and give it to the window:

   ```swift
   // Before
   app.open = { window.show() }

   // After
   app.open = { window.show(as: $0) } // a `StitchWindow`
   ```

2. A window of your own calls `StitchApp.showInDock(as: arrival)`, and with `.behind` it is ordered with
   `orderBack` instead of `makeKeyAndOrderFront`. `window.stitchArrive(arrival, isNew: true)` does that.
3. Delete a copy of `StitchApp.startedBehind` that you kept for a window that opens later.
