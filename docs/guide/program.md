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
`settings.change()`, the same code as the command.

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
