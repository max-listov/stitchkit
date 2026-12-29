---
title: Spoken commands
description: What a product can be asked for by voice, declared next to the function that does it; an assistant reads the list, picks a command and calls.
type: guide
status: active
created: 2026-12-28
updated: 2026-12-28
---

# Spoken commands

A product knows what it can do and what its things are called. An assistant knows how to listen. `stitchkit/spoken-commands` is what they agree on: the product gives a list of its commands with the names that are there now, the assistant picks one and calls it.

StitchKit calls no model here. How a sentence becomes a command, and who may ask, stays in the assistant.

## English in the product, any language in the client

**A product declares its commands in English only. The client knows the language of the person.**

- `when`, `not`, `asks`, `phrases` and the names the product gives are English. A name that a person gave, for example to a room, stays as they gave it.
- An answer and a refusal carry a code, data and English text. The client turns them into the language of the person.

So a new language is work for the client alone, and no product changes for it.

## Declare a command

```ts
import { createSpokenCommands, spokenCommand, spokenSlot } from 'stitchkit/spoken-commands';

const setMode = spokenCommand({
  when: 'Starts a programme of a device',
  not: 'Switching the device on or off',
  phrases: ['dishwasher on eco', 'run the dryer on fast'],
  effect: 'write',
  slots: {
    device: spokenSlot.one({
      asks: 'Which device',
      options: () => home.devices().map(({ id, names }) => ({ value: id, names })),
    }),
    mode: spokenSlot.oneOf({
      of: 'device',
      asks: 'Which programme',
      options: (device) => home.modesOf(device).map(({ id, names }) => ({ value: id, names })),
    }),
  },
  run: async ({ device, mode }) => {
    await home.setMode(device, mode);
    return { code: 'mode-set', text: `${device} is on ${mode}`, data: { device, mode } };
  },
});

export const spoken = createSpokenCommands({
  product: 'home',
  about: 'Runs the devices of a home',
  commands: { 'set-mode': setMode },
});
```

- `run` gets what the slots declare, with their types, and only after the call was checked against the lists of that moment. It returns what became of it: a `code`, the `text` in English and, when there is something to put in a sentence, `data`.
- `phrases` are examples of what people say, not a grammar. A few different ones are enough.
- Name a command after an ability, not a device. "Set the mode" is one command for three devices or three hundred; only the list of names grows.

| Slot | What is named |
|---|---|
| `spokenSlot.one` | one of a list |
| `spokenSlot.oneOf` | one of a list that the slot in `of` decides |
| `spokenSlot.number` | a number within `min`, `max`, `step` and with a `unit` |
| `spokenSlot.numberOf` | the same, with bounds that the slot in `of` decides |
| `spokenSlot.words` | free words, for example the text of a message |

With `optional: true` a slot may be left out, and `run` gets `undefined`.

## The list follows what is there

`options` and `range` are functions, asked anew for every list and every call. So:

- A device without programmes is not offered for "set the mode".
- When no device has one, the command is not on the list at all.
- `available: () => boolean` takes off a command that makes no sense now, for example ending a pause when there is none.

Tell the readers when something changed:

```ts
home.onDevicesChanged(() => spoken.changed());
```

They hear of it only when the list really is another one, so call it freely. The revision comes from the content and is the same after a restart.

A list the product built wrong, with one value twice or a thing without a name, is an error of `list()`. It is not left out in silence.

## Serve it

```ts
import { createSpokenCommandsContract } from 'stitchkit/spoken-commands';

const contract = createSpokenCommandsContract({ scope: 'client' });
const service = implement(contract, spoken.handlers);
```

Mount `service` like any other: over TCP or a Unix socket. `scope` is your own rule of who may call. Every product has the same three operations, over HTTP only:

| Operation | Route | What it gives |
|---|---|---|
| `list` | `GET /spoken/commands` | the commands and the revision; data only |
| `run` | `POST /spoken/run` | `{ code, text, data? }`, what became of it |
| `watch` | `GET /spoken/watch` | the revision, and each new one, as a [live feed](live.md#live-feeds) |

Call `spoken.close()` when the service stops.

## Read and call it

```ts
const api = createClient(createSpokenCommandsContract({ scope: 'client' }), { baseUrl });

const revision = followLiveFeed<SpokenRevision, SpokenRevision>({
  open: (signal) => api.watch.withOptions({ signal }),
  apply: (_, next) => next,
});
revision.subscribe(async () => {
  const { state } = revision.getSnapshot();
  if (state && state.revision !== list?.revision) list = await api.list();
});

const answer = await api.run({
  command: 'set-mode',
  named: { device: 'washer', mode: 'eco' },
});
```

Send the `value` of an option, not the name that was said. Say the answer in the language of the person: by `code` and `data` where the client has its own words, else by translating `text`.

## When a call is refused

Each refusal has a code, `details` and an English message, for the client to translate.

When the product cannot do what was asked, `run` throws its own `AppError`, and the client gets it as it was thrown:

```ts
throw new AppError('PHONE_LOCKED', { status: 409, message: 'The phone is locked' });
```

An error that is no `AppError` is a defect: the client reads `INTERNAL_SERVER_ERROR` and nothing of its text.

Every product also refuses with these codes, and then nothing was carried out:

| Code | Why | What the reader does |
|---|---|---|
| `SPOKEN_COMMAND_GONE` | the command cannot be asked for now | reads the list again |
| `SPOKEN_NAME_GONE` | what was named is not there, or not for this choice: `details.slot` | reads the list again |
| `SPOKEN_NUMBER_REFUSED` | the number is out of bounds or off the step; both are in `details` | tells the person what can be set |
| `SPOKEN_NAMING_INVALID` | a slot is missing, unknown or of another type: `details.problem` | asks the person, or is wrong itself |
| `CONFIRMATION_REQUIRED` | a person has to say yes first | asks, then sends the call again with `confirmed: true` |

`confirm: true` on a command asks for a confirmation every time. On an option it asks only when that one is named: the front door among the lamps. The list carries both, so a reader can ask before it calls. This makes the assistant ask; it proves nothing about who said yes. Decide who may call with `scope`.
