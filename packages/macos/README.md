# stitchkit-macos

What every Mac app in the menu bar writes again: a panel that opens and closes like the system's own,
a Quit that closes the window and leaves the item in the menu bar, a window that exists only while it is
open, the main menu, hints and lights under the pointer, notifications, and a start at login without a
window. It is Swift source for an app built with `buildMacosApp` from
[`stitchkit/service-host/macos`](https://github.com/max-listov/stitchkit/blob/main/docs/guide/local-service.md#run-it-on-a-mac).

It has no look of its own. Colours, corners, fonts, icons and shapes are the app's. Only where macOS has
a look and gives an app no view for it, on the [panel](#the-background-of-the-panel) and on
[hints](#hints), this draws the system's.

A part of the files also builds for [an iPhone](#an-app-for-the-iphone).

```bash
bun add -d stitchkit-macos
```

```ts
import { buildMacosApp } from 'stitchkit/service-host/macos';
import { macosAppSources } from 'stitchkit-macos';

await buildMacosApp({
  // …
  presence: 'menu-bar',
  program: {
    kind: 'swift',
    sources: [...macosAppSources(), '/path/to/project/macos/App/Main.swift'],
  },
});
```

The files compile into the app's own module, so there is nothing to import in Swift. All names begin
with `Stitch`. macOS 14 or later.

Xcode is not needed: the Command Line Tools build these files. In your own views `@State` does need it
since the macOS 27 SDK, where it became a macro with a plugin that only Xcode has. The type behind it
works without, and `StitchState` is its name here:

```swift
struct Row: View {
    @StitchState private var isOpen = false
    // …
}
```

## An app

```swift
import SwiftUI

@main enum Main {
    @MainActor static func main() {
        var home: HomeApp?
        StitchApp.run { app in home = HomeApp(app) }
    }
}

@MainActor final class HomeApp {
    private let item: StitchMenuBarItem

    init(_ app: StitchApp) {
        item = StitchMenuBarItem(name: "Home", panel: .init(width: 340)) {
            Text("Everything is off")
                .padding()
                .background(.regularMaterial, in: .rect(cornerRadius: 16))
        } menu: {
            app.quitItems(windowIsOpen: false)
        }
        item.button?.image = NSImage(systemSymbolName: "house", accessibilityDescription: nil)
    }
}
```

## An app for the iPhone

`iosAppSources()` names the files that need nothing of the Mac. Give them to the target of the app as
sources, with the [generated client](https://github.com/max-listov/stitchkit/blob/main/docs/guide/server.md#swift-clients)
beside them. iOS 17 or later.

| File | On an iPhone |
|---|---|
| `StitchLook` | Colours, text sizes, distances, corners and icons under one name on both |
| `StitchMarks` | Pictures by a word; `Image(stitch: mark)` shows one on both |
| `StitchFeed` | Follows the service, and again at once when the app comes back to the screen |
| `StitchRecords`, `StitchWork`, `StitchWatch`, `StitchState` | As on a Mac |
| `StitchOwnerChallenge`, `StitchPhoneInvitation`, `StitchPhoneKey` | [An answer of the owner](#an-answer-from-the-phone), signed with Face ID |

A view that both show is written once:

```swift
Label("Not reached", stitch: .warning)
    .font(.stitchRow)
    .padding(StitchSpace.group)
    .background(Color.stitchPage, in: .rect(cornerRadius: StitchCorner.card))
```

The values on a Mac are those of its own controls. On an iPhone the text follows the size that the person
chose. Names for what is particular to an app, such as the colour of a state, belong to the app.

## The menu bar item

- A click opens the panel. A second click, a click elsewhere, Escape and a change of app close it.
- A press without a mouse, by VoiceOver or a script, opens and closes it too.
- A right click or Control-click opens the menu. The drag that moves the item is left to the system.
- The panel stands under its item and stays inside the screen. Content that is too tall gets a limit, so a `ScrollView` in it scrolls.
- The content exists only while the panel is open. What has to survive belongs in a model.
- The panel takes the keyboard without bringing the app to the front, and its buttons show their tool tips there.
- The panel opens while the app is hidden, and the windows that the person hid stay hidden.

`item.button` is the system's button: set its image, title and font there. Set the tool tip through
`item.toolTip`, which stays away from an open panel. `StitchMenuPanelLayout` holds the width, the
distances and `fadeIn`.

### The background of the panel

`.stitchPanelSurface()` gives the content of the panel the system's popover material over what lies
behind the window, round corners and a thin edge, and a plain background for a person who reduced
transparency. `cornerRadius`, `edge` and `edgeWidth` are yours to change.

## Buttons under the pointer

A plain SwiftUI button does not answer the pointer. `StitchHoverButtonStyle` lights it up under the
pointer, more so while it is held down, and not while it is disabled. The shape and both colours are the
app's, so name your kinds once:

```swift
extension StitchHoverColors {
    static let home = Self(over: .primary.opacity(0.11), pressed: .primary.opacity(0.18))
    /// On a bright button.
    static let accent = Self(over: .white.opacity(0.13), pressed: .black.opacity(0.12))
}

extension ButtonStyle where Self == StitchHoverButtonStyle<Capsule> {
    static var homeCapsule: Self { .init(shape: Capsule(), colors: .home) }
    static var accentCapsule: Self { .init(shape: Capsule(), colors: .accent) }
}

extension ButtonStyle where Self == StitchHoverButtonStyle<Circle> {
    /// A bare icon: the light goes a little past it.
    static var homeIcon: Self {
        .init(shape: Circle(), colors: .home, reach: CGSize(width: 4, height: 4))
    }
}
```

`.stitchHover(Capsule(), colors: .home)` does the same for what is not a `Button`, such as a menu. For a
picture of the panel, `.environment(\.stitchHoverShown, true)` shows every control as it is under the pointer.

## Only a hand begins it

macOS says that the pointer came to a view also when the view came to the pointer: a list grew, a page
scrolled, another screen opened. With `StitchHand` nothing lights up or opens then. It waits for the first
real move of the hand, and that move begins it at once. The buttons above and the hints below follow this
rule. For your own views:

```swift
row.stitchHandHover { isUnder = $0 } // in place of `onHover`
```

An `NSView` has one `StitchHandHover` and tells it what its tracking area says:

```swift
private let hand = StitchHandHover()

override func mouseEntered(with event: NSEvent) { hand.enter { [weak self] in self?.isUnder = true } }
override func mouseExited(with event: NSEvent) { hand.leave(); isUnder = false }
```

`afterPress: true` is for a list that is pressed line after line at one place: a press that brought the next
line under the pointer counts as well. In a check, give `StitchHand.shared.pointer` a place of your own and
tell the moves with `hear(.mouseMoved)`.

## Hints

The tool tips of macOS come late and in one look. `StitchHints` says the same words under a control soon
after the pointer comes to rest, and at once at the next control beside it. A click, a key and scrolling
put them away. While a button of the mouse is down nothing is said, so no words lie in the way of what is
dragged. After the release they come with the next move.

```swift
Button("Send") { send() }.stitchHint("Send (⌘⏎)") // SwiftUI; the keys stand quieter
StitchHints.shared.attach(to: window) // every `toolTip` of the window, the toolbar too
```

The words of `stitchHint` are read when the pointer comes. The parts of an `NSSegmentedControl` that have
a `toolTip(forSegment:)` each say their own under themselves.

An `NSView` that shows more than words, such as a larger picture, is a `StitchHinting`: its `stitchHint`
says what comes, when, on which side and for how long. `StitchHints.shared.bubble` takes another look for
the words.

A view with many places that say something, such as the words of a text, follows the pointer itself. `room`
is the place in the view, and the hint starts at its left edge:

```swift
StitchHints.shared.enter(text, StitchHint(words: "A number", isAbove: true, room: word))
StitchHints.shared.leave(text) // the pointer is between the words
```

## A popover

Open a popover from an `NSView` with `StitchPopover`, and from a view of SwiftUI with `.popover`. Never call
`NSPopover.show` with a view of SwiftUI yourself: AppKit finds the place for the size it knows at that moment,
the view tells its size later, and the popover grows over the edge of the screen.

```swift
let card = StitchPopover { LampCard(lamp: lamp) }
card.onClose = { selected = nil }
card.show(at: table.rect(ofRow: row), of: table, edge: .bottom)
```

- `edge` is the side as it is seen, also in a flipped view. Where it has no room, another side is taken.
- All of it stays beside the Dock and the menu bar, also after its content has grown or the screen has changed.
- Content larger than the room gets what there is: a list scrolls and a text wraps. What cannot be smaller scrolls in the popover.
- It closes when its place is gone: the view left the window or was hidden, the place was scrolled away, or the window was closed.
- It stays alive while it is open, so the app keeps it only to close it or to give it other content with `update`.

A colour behind the content goes into `ground`, which reaches into the arrow too; a background of the content ends
at its edge. It is read again when an observed theme changes.

```swift
let card = StitchPopover(ground: theme.card) { LampCard(lamp: lamp) }
```

`behavior` and `animates` are those of `NSPopover`. `animates = false` also counts for one that is open: set it before
`close()` when another popover opens at once.

## The window

`StitchWindow` exists only while it is open. Closing it releases its views, and the last window takes the
Dock icon with it. macOS keeps its place under `name`; a window of a larger monitor comes back there,
where AppKit alone would bring it back narrower on the smaller screen.

```swift
let window = StitchWindow(.init(name: "Home.Window", size: .init(width: 980, height: 680), hasHints: true)) {
    .stitchHosted(HomeView(model: model))
}
window.didOpen = { $0.toolbar = toolbar }
app.open = { window.show(as: $0) }
app.leave = { window.close() }
```

`show(as:)` says for whom it comes: `.person` gets the keyboard, `.front` stands before the other windows
and leaves the keyboard where it is, and `.behind` disturbs nobody.

`prepare()` makes the window without showing it, for an app that first chooses what it shows. `didRelease`
is called when the window is closed and when `leave()` gives it to the next build: let go there of what
only the open window needed. After `leave()` the content is still on screen until the next build takes the
window, so take it over in the same turn of the main thread, as `begin(after:)` below does. `didOpen` is called for a new window and for one that `take` took over.

`StitchWindow` is the delegate of its window. For what else happens there, such as full screen, listen to
the notifications of `NSWindow`.

For its content there are two controllers. `StitchSplit` puts a sidebar, the work and its details side by
side; `offerDetails()` opens the details with a choice until the person closes them. Keep one
`StitchSplit.Choice` beside the window and give it to each new split, so that this decision outlives the
window. `StitchPages` shows one page at a time and leaves the others as they were.

`StitchToolbar` is the toolbar over them: the switch of the sidebar, and at the other end what the app names.

```swift
window.window?.toolbar = StitchToolbar("Home.devices", [
    .choice("Show", ["All", "On"], chosen: { model.filter }) { model.filter = $0 },
    .menu("Rooms", symbol: "line.3.horizontal.decrease", tip: "Show one room") { model.rooms.map(item) },
    .search("Search", prompt: "Room, device", text: { model.search }) { model.search = $0 },
    .button("Details", symbol: "sidebar.trailing", tip: "Show or hide details") { split.toggleDetails() },
])
```

A section with other parts gets a toolbar with a name of its own. `window.stitchToolbar` of an
`NSWindow` gives it back: call `sync()` when the app changes the choice or the text itself, and `find()` for
the Find command.

A list of your own to which rows come in at the top moves away under a person who reads further down. Take
`let reading = table.stitchReading { rows[$0].id }` before the change, and after `reloadData()` call
`table.stitchResume(reading) { (id: Int64) in index(of: id) }`. A list at its top has no reading and goes on
showing what is new. `StitchTable` does this itself.

## A long list

`StitchTable` is a native table that draws only the rows that are new or different, keeps the row that is
read in its place, leaves out the less important columns while it is narrow, and draws the times again on a
new day. What a row is and how its cells look is the app's:

```swift
let list = StitchTable<Entry>(name: "Home.Activity", columns: [
    .init(title: "Time", width: 120, isFixed: true),
    .init(title: "Action", width: 280),
    .init(title: "Program", width: 120, fromWidth: 860), // hidden while the table is narrower
]) { entry, column, table in cell(entry, column, table) }
list.table.style = .inset
list.onChoose = { records.selection = $0 }
list.onEnd = { records.loadMore() }
list.menu = { entry in [.stitch("Copy") { copy(entry) }] }
list.empty = { .stitchHosted(NoActivity()) }
watches = [
    StitchWatch({ records.records }) { list.show($0) },
    StitchWatch({ records.selection }) { list.choose($0) },
]
```

Put `list.scroll` into the window. `choose` selects a row and moves nobody, so a window that comes back with its
selection stays where it was read. `list.reveal(id)` also scrolls to the row, as soon as it is loaded: call it
where somebody asked for that row, as from a notice. `StitchWatch` shows a part of an `@Observable` state in AppKit, and only
when that part is another one. It ends with its object, so keep it beside the view. What a cell needs
besides its record, such as a picture that is loaded later, belongs into the row: a cell is drawn again when
its row differs.

## What the service says

`StitchFeed` follows the service: again when the line was lost, after one second and then ever later up to
ten, and at once after this Mac slept.

```swift
feed = StitchFeed(lost: { [weak store] in store?.lose($0) }) { [weak store, client] in
    for try await live in client.home.followWatch(apply: Home.apply) { store?.receive(live) }
}
feed.start()
```

`start()` also replaces the line that is there, as after a change of the address. A line that was replaced
can still bring a last answer, so ask `Task.isCancelled` before you take it. When `follow` itself finds that
the address changed, it calls `start()` and returns: the next line begins at once, and only a line that ended
by itself waits. Do so only for an address that is really another one, or nothing slows it down.

`StitchRecords` holds the pages of a journal that a window shows. The record says its number, its time and
whether it still goes on, and `read` asks the service with the filters of the app:

```swift
extension Entry: StitchRecord { nonisolated var isRunning: Bool { outcome == .running } }

records = StitchRecords { before in
    let page = try await client.activity.list(input: query(before: before))
    return .init(records: page.entries, total: page.total, next: page.nextBefore)
}
records.reload() // after a filter; `after: .milliseconds(200)` while a search is typed
records.follow() // after the service said that something changed
records.reveal(id) { filter = .all } // a record that a notice names, also on an older page
list.reveal(id) // and the list scrolls to it when it is there
```

Records and rows are compared, so the generated client needs `hashable: true` in `generateSwiftSDK`. Make
`records` in `init`, or let the closure call a method of your store: Swift refuses a call of the client
directly in the closure of a `lazy var`, with “default argument cannot be both main actor-isolated and
@concurrent”.

`StitchCleared` remembers what the person has already looked at, for a short list with a Clear button. A call
that went on at that moment still shows its result, and a journal that begins anew is not hidden.

`StitchWork` is one thing that a person started: it goes on, ends, or says why it did not happen.

```swift
Button("Restart") { work.run { try await service.perform(.restart) } }.disabled(work.isRunning)
if let failure = work.failure { Text(failure) }
```

Say once how the app words an error, when it starts: `StitchWork.words = { Words.of($0) }`. A place with other
words gives them to its own `StitchWork(words:)`.

## The main menu

Copy and paste work only through it. The app names what is its own:

```swift
StitchMenu.install([
    .app([.stitch("Settings…", key: ",") { window.open(.settings) }], quitItems: app.quitItems(windowIsOpen: true)),
    .edit([.stitch("Find…", key: "f") { window.find() }]),
    .init("View", [.stitch("Details", key: "i", isOn: { split.showsDetails }) { split.toggleDetails() }]),
    .window([.stitch("Home", key: "0") { window.show() }]),
])
```

`isOn` and `isEnabled` are asked each time the menu opens. `StitchMenu.words` takes another language. An
app with a File menu puts `StitchMenu.close()` there and says `.window(closes: false)`.

## Notifications

```swift
let notifications = StitchNotifications()
notifications.start { place in window.open(section: place["section"]) }
notifications.post(.init(id: "door", title: "The door is open", body: "Since 10 minutes", place: ["section": "doors"]))
notifications.withdraw(["door"])
```

The app has a switch of its own, `isOn` and `set`, beside that of macOS, whose refusal is `isBlocked`;
`openSettings()` shows the place where the person can change it, and `refresh()` reads it again. A
click on a notice gives its `place` back, which is text only: a number goes as its text. A notice that an
earlier version of the app sent has the place that version wrote, so read a missing name as “only open the
window”. `post(_:after:)` tells only what still holds after a while, such
as a lost connection, and tells it once until `withdraw`. `manner` is `.aloud` unless you say otherwise:
`.silent` is a banner without a sound, for an app that plays its own, and `.listed` is only a line in
Notification Center, for what the person was told before, such as after a restart. What is worth a notice is for the app to know.
Before `start` nothing is sent, so a picture or a check of the app stays silent.

### An answer in the notice

A notice can have buttons, and the app stays where it is when one of them is pressed:

```swift
notifications.start(open: { place in window.open(section: place["section"]) }) { button, place in
    access.answer(place["request"], allow: button == "allow")
}
var notice = StitchNotice(id: "request-7", title: "TV", body: "wants to beep", place: ["request": "7"])
notice.buttons = [
    .init(id: "allow", title: "Allow", needsUnlock: true),
    .init(id: "deny", title: "Deny", isDangerous: true),
]
notifications.post(notice)
```

A notice can stay in Notification Center for days, so read the request again before you answer it: it may be
answered in the window already, or over. A press says that somebody sat at the Mac and no more. Where that is not enough, let the button
open [a question to the owner](#a-question-to-the-owner).

Every set of buttons has a category of macOS, which the kit names. Do not call `setNotificationCategories`
yourself: macOS keeps only the last list, and the buttons of all other notices would be gone.

## Access to the Mac

Some things macOS gives an app only when the person allows them: to move the windows of other apps, to see
the screen, to hear and to see. `StitchAccess` asks for it at the moment when the person does what needs it,
and the person never has to look for the place in System Settings:

```swift
let control = StitchAccess(.accessibility, why: "It brings the window of an agent to the front.")

func show(_ window: AgentWindow) async {
    guard await control.ask() else { return } // the person said no, or closed System Settings
    window.bringToFront()
}
```

The kinds are `.accessibility`, `.screen`, `.microphone` and `.camera`. Where macOS asks by itself, which it
does once for the microphone and the camera, only its question appears. Otherwise `ask()` opens System Settings
at the right list and lays a bar over the end of it: what to do, why, and the way back. For Accessibility the
icon in the bar is the app itself and can be dragged into the list. The bar follows the window and is seen only
while System Settings are in front. As soon as the app is allowed, System Settings close and the window from
which it was asked is in front again. When the person closes System Settings, the bar is gone and the answer
is no; nothing asks again until the next `ask()`.

After the screen was allowed, macOS itself offers to open the app again in a sheet of System Settings, so they
stay open and the bar says to agree. The app sees the screen already without that.

`state` is `.on`, `.notAsked`, `.off` or `.forbidden`, for a line in the settings of the app. It asks nobody, and
is read again when the app becomes the active one. An app that never does, because it lives in the menu bar,
calls `refresh()` when it shows the line.

The microphone and the camera need a phrase in the `infoPlist` of `buildMacosApp`, and an app that is signed for
other Macs their entitlement; without `why` the bar takes the same phrase:

```ts
infoPlist: { NSMicrophoneUsageDescription: 'Home listens to what you ask it.' }
```

`StitchAccess.words` takes another language. macOS keeps what was allowed for the signature of the app: an app
that is signed anew by somebody else, or not at all, is asked for again.

## Show a place in the window

A command such as `home show devices --item Lamp` lets an agent open the place that a person should see.
`StitchShow` is the window's side. It waits until the app knows enough, opens the place, waits until it is
there, and answers with what is really open and where the window stands. A sheet that a person fills in is
left alone. The other side, for the service and the command, is `createMacosWindowAsks` and
`askMacosWindow` of
[`stitchkit/service-host/macos`](https://github.com/max-listov/stitchkit/blob/main/docs/guide/local-service.md#run-it-on-a-mac).

```swift
let show = StitchShow<Place>(
    window: { _ in window.window }, open: { model.open($0, as: $1) }, current: { _ in model.place },
    isReady: { model.isLoaded })
let asks = StitchFeed {
    for try await ask in try await client.window.asks() {
        let told = await show.answer(ask.place, front: ask.front)
        try await client.window.tell(ask.request, told)
    }
}
asks.start()
```

## A question to the owner

A command asks the service for something that only the owner may allow. `StitchOwnerAsks` is the app's side: it
takes the question that stands, lets the person answer once, and brings the answer back. The service's side is
`createMacosOwnerAsks` of
[`stitchkit/service-host/macos`](https://github.com/max-listov/stitchkit/blob/main/docs/guide/local-service.md#ask-the-owner-through-the-app).

```swift
let owner = StitchOwnerAsks { ask in
    try await StitchOwnerCheck.pass(reason: ask.reason) // Touch ID, or a window of your own before it
} tell: { ask, answer in
    _ = try await client.ownerAsks.answer(
        input: .init(id: ask.id, answer: .init(rawValue: answer.rawValue)))
}
let asks = StitchFeed {
    for try await live in client.ownerAsks.followAsks(apply: { $0 = $1 }) {
        guard case .current(let state) = live else { continue }
        owner.receive(state.ask.map { .init(id: $0.id, reason: $0.reason) })
    }
}
asks.start()
```

Two questions are never over each other. One that the service takes back closes its window of Touch ID. An
answer that did not reach the service is asked for again. `isAsking` says that a person is asked now: give it to
`isBusy` of [`StitchLiveApp`](#in-the-installed-app), so that no new build takes the place of this one meanwhile.
Start the feed also when the app begins in the menu bar only: the service opens a closed app that way.

## An answer from the phone

The owner can answer the same question from an iPhone. `StitchPhones` in the app on the Mac keeps the phones the
owner allowed and checks what they signed. The service's side is
[`phone` of `createMacosOwnerAsks`](https://github.com/max-listov/stitchkit/blob/main/docs/guide/local-service.md#let-a-phone-answer).

```swift
let phones = StitchPhones(
    group: "A1B2C3D4E5.com.example.phones", program: "com.example.messages",
    machine: .init(id: machine.id, name: machine.name)
) { check, answer in
    _ = try await client.ownerAsks.answer(
        input: .init(id: check.id, answer: .init(rawValue: answer.rawValue)))
}
// In the feed of `StitchOwnerAsks`, beside `owner.receive`:
phones.receive(
    state.phone.map { .init(id: $0.id, challenge: $0.challenge, keyId: $0.keyId, signature: $0.signature) })
```

The person at the Mac sees nothing of a check. The list is read for every signature, so a phone that was removed
is refused from that moment.

A phone becomes known with the QR code that connects it, and may answer after a face and a finger. Nobody types a code.

```swift
// On the Mac, while the window with the QR code is open. `link` is the one your service made.
let shown = try phones.invite().added(to: link) // and `phones.endInvitation()` when it closes
// The phone has connected, and the service carries its key and its seal.
try phones.pin(.init(id: device.id, name: device.name), publicKey: publicKey, seal: seal)
// At once, or later with one button.
let enrolment = try phones.begin(for: device.id) // `challenge` and `signature` go to the phone
try phones.take(signature)                       // what the phone signed
let phone = try await phones.allow()             // Touch ID; nil when the owner said no
```

```swift
// On the iPhone. Give only `link` on, and keep `invitation.mac` with the pairing.
let (link, invitation) = StitchPhoneInvitation.taken(from: scanned)
guard let invitation, let key = try StitchPhoneKey.current(or: true) else { return }
let publicKey = key.identity.publicKey
let seal = invitation.seal(publicKey, device: myDeviceId)
// The Mac asks for the right.
let signature = try await key.enrol(enrolment, mac: mac, device: myDeviceId) // Face ID
```

- **What is added to the link is a secret of the screen.** It stands in the fragment and is good for one phone. Do not
  copy that link, log it or read it aloud, and give the service only the link without it.
- **`pin` allows nothing.** `allowed` of a phone in `list()` says since when it may answer. A device that connects anew
  is asked for a face and a finger anew.
- **`stop` takes the right away and keeps the key,** so the button gives it back without a QR code. `remove` forgets the
  phone: call it when the product disconnects the device.
- **The phone signs for one Mac, one device and one key.** `enrol` throws `StitchPhoneEnrolment.Trouble` before it asks
  for the face. `.otherKey` means that another phone has answered the QR code in its place: say so, and have the owner
  disconnect it at the Mac.
- **A Mac without Touch ID cannot allow a phone.** `.notPinned` of `begin` means that the phone has to read a QR code:
  a phone that connected before, or one with a new key after its face was changed.

The question of Touch ID says that the iPhone has just asked for the face. Say the same in your window. A finger without
that look allows a phone that is not the owner's.

Show who may confirm from `list()`, and never from a list of the service: that one can be changed by any program of
the user. A key whose device the product no longer knows stays there until it is removed, so show it too.

```swift
// On the iPhone. `StitchOwnerChallenge` reads what is shown out of the bytes that are signed.
let challenge = try StitchOwnerChallenge(bytes)
guard let key = try StitchPhoneKey.current() else { return }
let signature = try await key.sign(challenge) // Face ID, every time
```

Show `reason` and every one of `details` whole. When the bytes cannot be read, or the text does not fit, do not sign and
send the person to the Mac.

The list is in the keychain, in a group that macOS opens only to apps of your team: the app needs
`keychain-access-groups` and a provisioning profile. Whoever can sign with your developer certificate can open it too.
Say so next to the switch.

There is a second limit while a phone is being connected. A program that records the screen can read the QR code before
the phone does. It gets its own key allowed only if it also stands in for the service and the owner lays the finger down
although the iPhone asked for no face. → [ADR 0441](../../docs/decisions/0441-a-phone-is-allowed-with-a-face-and-a-finger.md)

## The program of the app

`StitchProgram` runs the command line program that belongs to the app, for what a service cannot do to
itself: install, start, stop, update.

```swift
let home = StitchProgram(name: "Home", command: ["/Users/example-user/.local/bin/home"])
let status = try JSONDecoder().decode(Status.self, from: await home.run(["service", "status"]))
```

It adds `--json` and gives the answer back. A refusal of a StitchKit program becomes an error with its
words and its hint; anything else it says is for its log and not shown. `accepts` names the exit codes that
are an answer too. The program may outlive the app, so an update can close it.

`StitchService` is the background service through that program, for the settings of the app:

```swift
let service = StitchService(label: "com.example.home", program: home)
await service.refresh() // status: running, lastExit, logPath, …
if service.condition == .unfinished { try await service.perform(.install) }
try await service.perform(.restart)
```

`condition` is the status in one word. It is `.unknown` as long as nobody said how the service is, which is
not the same as `.stopped`, and `.unfinished` after an installation that was cut off: nobody stopped the
service then, and `install` finishes it. After a reading that gave no status `statusFailure` says why:
show it beside `.unknown`. The command for the status has to answer with all that `status()` of
`createMacosService` gives, and an output schema that lists only some of its fields drops the others.
What your program says besides, read with `try service.status(as: Own.self)`: it is the same answer, and
the program does not run again.

`working` is what goes on now. While `isSilenceExpected` is true, the person stopped the service or is
changing it, so an app that hears nothing has no problem to tell. Give `arguments` when your command line has other words
than `service start`. A command of the app's own during which the service pauses too, such as an update,
goes into `service.expectSilence { try await home.run(["update"]) }`.

## Marks of agents

An app that shows which agent did something has its marks in the build and needs no resource files:

```ts
import { macosMarksSource } from 'stitchkit-macos';

generated: {
  'AgentMarks.swift': macosMarksSource({
    name: 'agents',
    svgs: { claude: claudeSvg, codex: codexSvg },
    aliases: { anthropic: 'claude' },
    draw: (svg, width) => new Resvg(svg, { fitTo: { mode: 'width', value: width } }).render().asPng(),
  }),
}
```

`StitchMarks.agents.image("claude-code 2.1", size: 14)` finds the mark by the first word of a name, and
answers nil for a program that has none. `StitchMarks.agents.words` are all of them, for a check that each can
be drawn.

## Checks and pictures of the app

`macosCheckSources()` gives a program that checks the app its base, so that it needs no test framework and no
Xcode. Never give these files to a build that is released.

```swift
@main enum Checks: StitchChecks {
    @MainActor static func main() async {
        group("words") { expect(Clock.duration(1_000) == "1 s", "a second") }
        await group("the service", waiting: service)
        finish() // says the count, and ends with 1 after a failure or when nothing was checked
    }
}
```

`StitchCheckOwner` stands for the person at the Mac where the app takes `StitchOwnerCheck.pass`.

A person may work at the Mac where a check or a picture opens the windows of the app. `StitchApp.viewer` says who
looks at them. Set it before the first window:

| `StitchApp.viewer` | For | The windows |
|---|---|---|
| `.person` | the app in use, set from the start | come as the app asks |
| `.nobody` | checks | are open for the app, transparent, and let clicks through |
| `.camera` | pictures | are drawn whole and at once, behind the others |

With `.nobody` and `.camera` the app has no Dock icon, and no window takes the keyboard or comes before the
others. `StitchApp.hasDockIcon` still says whether the app would have its icon.

A window for `.camera` can be seen, so whoever takes the picture puts it on a screen that nobody looks at:

```swift
StitchApp.viewer = .camera
let shown = window.prepare() // made, and not on screen yet
shown.setFrameOrigin(place)
window.show() // stays at that place
```

The panel of the menu bar stands above usual windows on any screen; it comes where its `anchor` is. A window
that comes in another way than from `StitchWindow`, such as a sheet, needs `window.stitchFollowViewer()` before it.

## Starting and quitting

| Set | What it does |
|---|---|
| `app.open` | Shows the window: a start by the person, a click on the Dock icon or in the Finder. Not called when the login started the app, or when it was started with `--menu-only`. It is told for whom: `.person`, or `.behind` after a start with `--behind`. Give that to `show(as:)`, also when the window opens only later. |
| `app.leave` | Closes the window. With it, Quit closes the window and stays in the menu bar; Quit Completely ends the app. |
| `app.willEnd` | The last call before the process ends. |
| `app.dockItems` | Further items of the Dock menu. |
| `app.words` | The words of the ways out, for another language. |

A logout, a restart, an update and a script always end the app. `StitchWindow` shows the Dock icon and
takes it away; for a window of your own call `StitchApp.showInDock(as:)` when it opens and
`StitchApp.hideInDock(afterClosing:)` in its `windowWillClose`.

## After a restart

macOS brings back every app that was open at the logout as it was, with its window and Dock icon. That
stays so unless the app asks for a quiet start:

```swift
@MainActor final class HomeApp {
    private let login = StitchLoginItem()

    init(_ app: StitchApp) {
        // …
        login.startQuietly()
    }
}
```

After a login the app then stands in the menu bar only, also when its window was open before. macOS no
longer opens it again by itself; instead `startQuietly` makes it a login item at the first start of the
installed app. It does not turn the item on again after the person turned it off, also not after an
update. An app outside `/Applications` and `~/Applications` does not become a login item. macOS does not
tell whether the person turned an app off or never decided, so an app that has had its own switch until
now is turned on once more.

A switch for the settings shows `login.state` and calls `login.set`, which throws what macOS answers:

```swift
Toggle("Open at login", isOn: Binding(
    get: { login.state == .on },
    set: { on in
        do { try login.set(on) } catch { problem = error.localizedDescription }
    }))
    .disabled(login.state == .notInstalled)
    .onAppear { login.refresh() }
```

`.needsApproval` means that the person has to allow it in System Settings; `StitchLoginItem.openSettings()`
opens the place.

An app that has its own delegate can use it too. It opens its window at the start only when
`StitchApp.startedQuietly` is false.

After an update the app stays without its window too, when `installMacosApp` gets
`quietArgs: ['--menu-only']`.

## While you work on it

[`runMacosAppLive`](https://github.com/max-listov/stitchkit/blob/main/docs/guide/local-service.md#see-an-edit-at-once)
shows an edit in the running app at once. It needs `macosLiveSources()` beside the other sources, and one
line before the first window opens:

```swift
#if STITCH_LIVE
StitchLiveReload.shared.start()
#endif
```

Windows come back where they were. For what only the app knows, such as an open section, give it two
functions; the value is `Codable`:

```swift
#if STITCH_LIVE
StitchLiveReload.shared.start(save: { model.section }, restore: { model.section = $0 })
#endif
```

The condition is set in a live build only, and the file is only in `macosLiveSources()`: never give that
to `buildMacosApp`, and nothing of it is in a released app.

### In the installed app

[`keepMacosAppLive`](https://github.com/max-listov/stitchkit/blob/main/docs/guide/local-service.md#see-an-edit-in-the-installed-app)
shows every edit in the installed app, in the same process and the same window. It takes
`macosInstalledLiveSources()`, and the app needs two things.

Its own start is left out, because another program holds the process:

```swift
#if !STITCH_LIVE_APP
@main
#endif
enum Main { … }
```

And one more file, which a release does not compile, says what one build hands to the next. The two builds
share no type, so only plain values and objects of macOS go across:

```swift
@_cdecl("stitch_live_app")
public func stitchLiveApp() -> UnsafeMutableRawPointer { StitchLiveBuild.make { AppDelegate() } }

extension AppDelegate: StitchLiveApp {
    /// What the person looks at.
    var place: [String: Any] { ["section": model.section.rawValue] }
    /// Something only the app knows of. A word that is typed and an open sheet are waited for anyway.
    var isBusy: Bool { bar?.isOpen == true }

    /// Reads what will be shown, while the build before is still on screen. Announce nothing here.
    func warm(for place: [String: Any]) async {
        model.section = (place["section"] as? String).flatMap(Section.init) ?? .home
        await model.load()
    }

    /// Ends connections and timers. The window keeps its content until the next build puts in its own.
    func leave() -> [String: Any] {
        model.stop()
        return place.merging(["window": window.leave() as Any, "item": bar?.leave() as Any]) { $1 }
    }

    func begin(after left: [String: Any]) {
        bar = makeBar(in: left["item"] as? NSStatusItem)
        if let given = left["window"] as? NSWindow { window.take(given) }
    }
}
```

`window` is a `StitchWindow` here: `leave()` gives the window away as it stands, and `take` puts the new
content into it. `stitchReading` and `stitchResume` of an `NSTableView` carry the row that is read, by a
number or a text that both builds know. `NSTableView.stitchRow(of: reading)` names it, for an app that first
has to load the page where it is.
`stitchScrolled` and `stitchScroll(to:)` of a window how far each of its lists is scrolled.

The console says "Class … is implemented in both …" for every class of the app after an edit. That is meant:
each build brings its own classes, and none of them goes to the next one.

A SwiftUI list finds its rows only when it is drawn, so one that is made in `begin` comes up at its top. To
keep the place, make the content in `warm`: put it into a window that is never shown, at the size of the
real one, scroll it there, and move its `contentViewController` over in `begin`.

`StitchMenuBarItem(name:panel:in:)` takes the item that the `leave()` of the one before gave away. An app
that runs with `StitchApp` writes a small class for `StitchLiveApp`, keeps its `StitchApp(start:)` there and
answers with it as `delegate`. Its own `main` calls `run()` of the same one.

You can take one half without the other: `StitchMenuBarItem` works in an app that has its own delegate.
