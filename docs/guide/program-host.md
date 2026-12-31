# A program and its host

A host is a program in which people talk to agents. Your program is one that those agents work in: a
messenger, a browser, a phone. `stitchkit/program-host` is what the two say to each other over the Unix
socket of your service: what an agent does in the program, what it asks its person for, and what the
program brings into a conversation by itself.

The host has the schemas and the program has `createProgramHost`, so neither writes the contract anew.
The module opens no socket and keeps nothing. Your program has the actions, the questions and the
permissions.

## Answer the host

```ts
import { defineContract } from 'stitchkit/contract'
import { implement, serveNode } from 'stitchkit/node'
import {
  createProgramHost,
  ProgramEntrySchema,
  ProgramListInputSchema,
  programActivityEndpoints,
  programAskEndpoints,
  programPermissionEndpoints,
} from 'stitchkit/program-host'

export const activity = defineContract(
  { prefix: 'activity' },
  programActivityEndpoints({ entry: ProgramEntrySchema, list: ProgramListInputSchema }),
)
export const ask = defineContract({ prefix: 'access/ask' }, programAskEndpoints)
export const permission = defineContract({ prefix: 'access/permission' }, programPermissionEndpoints)

const host = createProgramHost({
  entries: (conversation, limit) => journal.last(conversation, limit), // the newest first
  list: ({ conversation, before, limit }) => journal.page({ conversation, before, limit }),
  picture: (sha256) => pictures.find(sha256),
  sound: (ref, { signal }) => voices.read(ref, signal), // { mediaType: 'audio/ogg', base64 }
  show: (id) => app.show(journal.placeOf(id)),
  open: (ref) => app.showChat(ref),
})
journal.onChange(host.changed)

const server = await serveNode({
  unix: socketPath,
  services: [
    implement(activity, host.handlers.activity),
    implement(ask, host.handlers.asks),
    implement(permission, host.handlers.permissions),
    // …the services your own app and command use
  ],
})

// For the shutdown: first the readers, then the server.
host.close()
await server.shutdown()
```

- Call `changed()` when an action, a question or a permission came, changed or went. A reader is told only what is new to it.
- `picture`, `sound`, `show` and `open` may be left out. The host is then told that there is none, or that nothing was shown.
- Every operation is refused with `PROGRAM_CALLER_REFUSED` unless the kernel says that the caller is a process of the same user. Node cannot ask the kernel, so the service runs on Bun.
- With a scope of your own, say it in `defineContract` and use your own `implement`.

What is not known is left out of an action or a question, and is never `null`. Words may be given in several
languages, by their tags: `{ en: 'Read Chat', de: 'Chat lesen' }`.

An action keeps its `id` from `running` to its end, and `list` gives older ones. What the program works with is
its `place`: a page, a chat or a device, with a title, an address and a picture. Pictures are named by their
SHA-256 and read with `picture`.

### Fields of your own

An app of your own may read the same feed with more in it. Extend the two schemas. The host leaves out what
it does not know, and `generateSwiftSDK` makes the client of your app from the same contract.

```ts
const Entry = ProgramEntrySchema.extend({ client: z.string(), project: z.string().nullable() })
const List = ProgramListInputSchema.extend({ search: z.string().optional() })

const activity = defineContract(
  { prefix: 'activity' },
  programActivityEndpoints({ entry: Entry, list: List }),
)
const host = createProgramHost<z.output<typeof Entry>, z.output<typeof List>>({ entries, list })
```

## Ask the person

```ts
const owner = createMacosOwnerAsks({ app, teamIdentifier, phone: { programName: 'Messages', machine } })

const host = createProgramHost({
  entries,
  list,
  asks: {
    open: () => requests.open(), // { id, conversations, request, details, expiresAt, grant }
    show: (id) => app.showRequest(id),
    decide: {
      owner,
      question(ask, grant) {
        const permission = grant && permissions.checked(ask, grant) // throws an AppError when it cannot be given
        return {
          reason: permission ? `${ask.request}, and ${permission.words}` : ask.request,
          details: ask.details,
          content: { message: requests.messageOf(ask.id), permission },
        }
      },
      take(id, answer) {
        if (!answer.allow) return requests.deny(id, answer.caller)
        const taken = requests.allow(id, answer.content, answer.confirmedBy, answer.caller)
        if (taken) void send(answer.content.message) // the host does not wait for it
        return taken
      },
    },
  },
})
```

Any process of the user can call the socket, so a yes from there is not yet the word of the owner. The module
asks them first, with Touch ID or by the signature of their phone, and only then calls `take`. A no is taken
at once.

- `question` gives the words of your program, never those of the agent. With a `grant` they have to name the whole permission.
- `content` is what will be carried out: the whole text, who gets it, a digest of every file, the permission as it will be kept. A phone signs it, and `take` gets exactly the one that was confirmed. The question is read again after that. When it is another one by then, the answer is `changed` and nothing is allowed.
- `confirmedBy` says whether it was the computer or a phone, and which. `caller` is the process that brought the answer. Both are for your journal.
- A question that is gone after `changed()`, and a caller that leaves, take back what the owner is asked.
- `take` takes the answer and keeps the permission. Return `false` when the question is gone. The call ends when it returns, so start what takes long and do not wait for it.
- `conversations` are all that wait for this answer. When an agent asks the same again, keep the question and its one entry with `approval: waiting`: the agent gets a letter for each such entry.
- Without `decide`, or with `decidable: false` in a question, the person answers in the program.
- An action that waited for a person has `approval` in its entry. Say `waiting` only once the call is over: a call that still waits brings the answer itself.

### The next times too

`grant` in a question offers more than this once: to whom, for which agents and how long, in the words of the
program. The person picks one of each, or a date where `allowCustomDate` is set. With `mode: 'only'` the
question is about a permission, and a plain yes is refused with `PROGRAM_GRANT_REFUSED`.

A phone allows this one time only. The module gives `signable` to a question that a phone may answer, which
needs an `owner` with `phone` and a `grant` that is not `only`.

### What is allowed already

```ts
permissions: {
  of: ({ conversation, machine, project }) => permissions.of({ conversation, machine, project }),
  revoke: (id) => permissions.revoke(id),
}
```

The host shows what holds for a conversation and lets the person take it back. A permission has a `name`
in the words of an action, the `place` it is for, and a `scope`: this session, its project, its machine or
all. `expiresAt: null` holds until somebody revokes it. No owner is asked for a revocation, because it only
makes less. Say `tells: ['permissions']` in the registration of the program.

To such a program the host also says whose the conversation is: `machine`, `session` and `project` stand
beside `conversation`. Find a permission for a project or a machine by them, because the agent may work on
another machine. What the host does not know is absent, and then such a permission cannot be told for it.

## Whose conversation it is

```ts
const conversation = resolveConversationId(process.env)
const present = resolveConversationId(process.env, session) // what the host says of this session
```

A runtime of agents names the conversation in the environment of the commands it starts. Your command reads
it there and sends it to your service. It is `undefined` when no agent started the command, and when two
runtimes are named: one of them was started by the other, and nothing says which one this is.

An MCP server can outlive a conversation and still has the name of the old one. Where you can ask the host
about the session, give its answer too: `{ provider, conversation, conversations }`. An earlier conversation
of the session is then the present one, and of two names that of its runtime counts.

## What a program brings

A message that came into a chat the agent follows, or a card about a device or a page, is brought by the
program: it gives the meaning in fields, and the host makes the words for the agent and the card for the
person. `BroughtInputSchema` is what you send, and a wrong name in it is an error. `BroughtSchema` is what you
read. Both forms may also stand as the `result` of an action.

A voice or a track may be played where it is shown. Its attachment has two fields for that:

- `waveform` is how loud it is from its beginning to its end: 1 to 400 whole numbers from 0 to 100. Leave it out when you do not know it.
- `sound` is what your program finds the sound by, up to 512 characters. Nobody else reads what is in it.

The host asks for the sound with `POST /activity/sound` only when a person plays it, and `createProgramHost`
takes it from your `sound`. It may have 8 MiB and take 30 seconds. Answer `undefined` when it is gone: the host
gets `PROGRAM_SOUND_GONE` with the status 404 and can offer the chat instead. What you throw stays an error of
the program. `signal` ends when the person no longer waits or the time is over.

## The host's side

```ts
import { lenientProgramAnswers, ProgramDeclarationSchema, strictProgramAnswers } from 'stitchkit/program-host'

const program = ProgramDeclarationSchema.parse(file) // name, command, socket, contract, …
const page = lenientProgramAnswers.page.parse(answer)
```

- `lenientProgramAnswers` reads what a program says while it works. Programs are updated on their own, so an optional field that cannot be read, `null` too, is left out and the rest stays. A question whose `details` or `grant` cannot be read stays too, and is answered in the program: a yes would allow what the person has not seen. `permissions` are read all or not at all: they are `null` when one cannot be read, because a shorter list would say that less is allowed than is. They are absent when the program does not tell of any.
- `strictProgramAnswers` is for a test of a program and for a command that checks one. Every wrong name is told.
- A program with a `socket` says `contract: 1` in its file; `registerProgram` writes it. One without a socket needs only its name and command.
- `programGrantProblem(offer, choice)` says why a choice is not one that was offered, before it is sent.
