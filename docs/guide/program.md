# Folders and settings of a program

`stitchkit/program` gives a program that is installed on a machine two things: the folders it keeps its
files in, and settings that a person changes with a command. Bun or Node, on Linux and macOS.

## Folders

```ts
import { programFolders } from 'stitchkit/program'

const folders = programFolders({ name: 'notes', kind: 'user' })
folders.config // ~/.config/notes
folders.socket('agent.sock') // ~/.local/state/notes/agent.sock
```

| Folder | What it is for | `user` | `machine` |
|---|---|---|---|
| `config` | what a person sets | `~/.config/<name>` | `/etc/<name>` |
| `data` | what must not be lost | `~/.local/share/<name>` | `/var/lib/<name>` |
| `state` | journals, locks, sockets | `~/.local/state/<name>` | `/var/lib/<name>/state` |
| `cache` | what can be deleted at any time | `~/.cache/<name>` | `/var/cache/<name>` |
| `libexec` | programs that other programs start | `~/.local/libexec` | `/usr/local/lib/<name>` |

- `machine` is a service of the whole computer, on Linux. The folders are named on every system, so a script
  on a Mac can build the settings of a server. They are made only on Linux, or under a `root` of your own.
- The home is `HOME`, so a program that a test starts with another `HOME` does not touch the real files. A
  folder that belongs to another account is not taken: `sudo` on a Mac keeps the `HOME` of the person, and
  the program works in the home of root then.
- `XDG_*` is not read: a terminal may have it and a service does not, and the two would work with
  different files.
- `socket` refuses a path that is longer than the system takes.
- A test in the same process gives a `root`. It stands for the home, or for `/`, and the real folders are not touched.

Nothing is made until something is written.

A program that asks only for folders, such as a client that looks for the socket of a service, imports `programFolders` from `stitchkit/program/folders`. It is the same function, without the settings and Zod.

## Settings

Describe each setting once: its schema, its default, and what it changes in plain words.

```ts
import { z } from 'zod'
import { secret } from 'stitchkit/env'
import { defineSettings, programFolders } from 'stitchkit/program'

export const settings = defineSettings({
  folders: programFolders({ name: 'notes', kind: 'user' }),
  settings: {
    places: {
      schema: z.int().min(1),
      default: 2,
      changes: 'How many exports go at once',
      check: (places) => (places > 8 ? { warn: 'the exports will wait for memory' } : undefined),
    },
    priorities: {
      schema: z.record(z.string(), z.int()),
      default: {},
      changes: 'Which notebook is exported first',
    },
    token: { schema: secret(z.string()).optional(), changes: 'The key of the server', restart: true },
  },
})

settings.read().places
await settings.change([{ name: 'priorities', key: 'work', value: 10 }], { why: 'the report is due' })
```

- **All of them live in one file** of the `config` folder, `settings.json`. Names it holds and this version does
  not know stay there, because two versions may work side by side.
- **`read` is synchronous and always reads the file.** A value that its schema refuses throws when it is
  asked for, so it does not take the others away. A file that is broken or may not be read is refused, and is
  never taken for the defaults.
- **`change` makes all its changes or none.** Callers go one at a time. After the write the values are read
  again, by the code the program reads them with. When they are not there, the file before is put back and the
  call fails with `NOT_WRITTEN`.
- **`check` looks at the machine before a write** and answers `{ warn }` or `{ refuse }`. Its second argument
  holds all the values as they will be.
- **`confirm`**, an option of `defineSettings`, asks the running program whether it has the new values. A reason
  in its answer takes the change back.
- **`plan`** checks a change and writes nothing.
- **The journal** in the `state` folder keeps the last 500 changes: the value before and after, who, when and why.
- **A `secret()` value** is only in the file of the settings. The journal, a log, an error and `list` do not have it.

The files of a user program are open to its account only. The settings of a machine without a secret can be read
by everybody and changed by the account that owns `/etc/<name>`. A file that is there already and closed to
others stays closed.

### In a window

A window draws the settings from the same declaration. `title` and `place` say what it is called and where it
stands, and `opens` says whether a change gives more rights:

```ts
const settings = defineSettings({
  folders,
  settings: {
    places: {
      schema: z.int().min(1).max(16),
      default: 2,
      changes: 'How many exports go at once',
      title: 'Exports at once',
      place: { page: 'exports', section: 'Limits' },
    },
    sharing: {
      schema: z.enum(['nobody', 'family', 'everybody']),
      default: 'nobody',
      changes: 'Who may read the notebooks',
      title: 'Sharing',
      place: { page: 'access' },
      opens: (before, after) => before === 'nobody' || after === 'everybody',
    },
  },
})
```

`list()` repeats `title` and `place` and adds the `kind` of the value, read from the schema:

| `kind.type` | The field | What else it says |
|---|---|---|
| `toggle` | a switch | |
| `choice` | one of `options` | |
| `number` | a number | `whole`, `min`, `max`, `above`, `below`, `step` |
| `text` | a line of text | `minLength`, `maxLength`, `format` such as `uri` or `duration` |
| `list`, `entries`, `object` | what is in `parts` | `minItems` and `maxItems`; `keys`, when only some names are allowed |
| `either` | one of the kinds in `parts` | |
| `unknown` | none: show the value and do not offer to type it | |

`optional` and `nullable` say that the value may be left out or be `null`. `title` and `description` of a field
come from `.meta({ title })` and `.describe()` of its schema. It is the value as it is given: one that a schema
turns from a text into a number is a `text`.

`parts` is one flat list. Each part has its own `kind` and names in `holder` what it lies in: 0 is the setting, N is
the Nth part. The part of an object has its `field`. For `z.array(z.object({ from: z.int() }))` it is:

```ts
[
  { holder: 0, kind: { type: 'object' } },
  { holder: 1, field: 'from', kind: { type: 'number', whole: true } },
]
```

**A change that gives more rights** has `opens: true` in the answer of `plan` and `change` and in the journal, also
when it is a secret. All changes of one setting are judged by what they lead to together. When the value before
cannot be read, the change counts as one that opens. Ask the person where the program can, and refuse where it has not:

```ts
try {
  await settings.change(changes, { why, mayOpen: false })
} catch (error) {
  if (!(error instanceof SettingsError) || error.code !== 'OPENS_MORE') throw error
  await askThePerson(changes)
  await settings.change(changes, { why })
}
```

`mayOpen: false` decides while nobody else can write. After a `plan` the value could have changed.

A program that wants a place for every setting demands it with a function of its own, and then the compiler finds
the one that has none:

```ts
import type { SettingDefinition, SettingSchemas } from 'stitchkit/program'

type Place = { page: 'exports' | 'access'; section?: string }

export function appSettings<const T extends SettingSchemas>(settings: {
  readonly [N in keyof T]: SettingDefinition<T[N]> & { title: string; place: Place }
}) {
  return settings
}

defineSettings({ folders, settings: appSettings({ places, sharing }) })
```

### In a file the program already has

A program that keeps a JSON file in its `config` folder names it, and the settings are members of that file. There
is no second file whose values could differ:

```ts
export const settings = defineSettings({ folders, file: 'machine.json', settings: { places } })

await settings.changeOthers((others) => ({ ...others, nodes: ['attic', 'cellar'] }))
```

Whatever else writes that file has to use `changeOthers`. It gets the members that are not settings, answers with
all of them that shall stay, and waits for its turn with `change`, also in another process. A writer of its own
could put back what `change` has just replaced. A setting in the answer is refused, because only `change` keeps
the journal.

## The command

```ts
import { createCli, defineSettingsCommand } from 'stitchkit/cli'

await createCli({ name: 'notes', version, commands: [defineSettingsCommand(settings)] })
```

```bash
notes settings                                     # all of them
notes settings places                              # one, and who changed it last
notes settings places 3 --why "a faster disk"
notes settings priorities work 10 --why "the report is due"
notes settings priorities work --reset --why "it is sent"
notes settings places 3 --dry-run                  # check it, change nothing
notes settings token --why "a new key"             # asks for it without showing it, or reads a pipe
```

`--json` answers with `SettingsCommandOutputSchema`. A window of the program calls `settings.list()` and
`settings.change()`, the same code as the command. The command says when a change gives more rights, and makes it:
whoever types it is the person.

## Moving from other folders

```ts
import { moveProgramFolders } from 'stitchkit/program'

await moveProgramFolders({
  folders,
  moves: [{ from: '/Users/example-user/Library/Application Support/Notes', to: folders.data }],
})
```

Stop the program first. Every file is copied and compared before the old place is given up, and a failure
takes the copies back. A file that differs in both places stops the move before anything is touched.

The old files stay in `<state>/moved` for `keepDays`, 30 by default, and a later call deletes them. A call that
finds nothing to move does nothing, so it can stand in the start of the program.
