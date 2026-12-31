# Installing products

`stitchkit/products/install` installs, updates and reads command-line products and their services on a macOS or Linux machine. It is for an application that has a button "Install" next to somebody's product: the same three calls serve every product that releases by one contract.

- **The product** describes itself and publishes signed releases.
- **The application** says which products it installs and where they run.
- **StitchKit** reads the release, proves it, shows a plan and runs it. It knows no product by name.

## Install a product

```ts
import { createLocalProductMachine, createProductInstaller } from 'stitchkit/products/install';
import { product as demo } from 'demo/product';

const installer = createProductInstaller({
  machine: createLocalProductMachine(),
  products: [{ product: demo, source: { kind: 'github-release' } }],
});

const [state] = await installer.status({ products: ['demo'] });
// { product: 'demo', presence: 'installed', version: '1.0.0', latestVersion: '1.1.0', update: 'available', … }

const plan = await installer.plan({ products: ['demo'] });
// { products: [{ product: 'demo', action: 'update', … }], steps: […], digest: '…' }

if (plan.digest) {
  const outcome = await installer.apply({
    products: ['demo'],
    digest: plan.digest,
    onEvent: (event) => console.log(event),
  });
}
```

`status` and `plan` change nothing. `apply` plans again and runs only when the digest is still the same; otherwise nothing runs, and it answers `outcome: 'plan-changed'` with the current plan.

### Install several at once

Every call takes a list; one product is a list of one. The list gets one plan and one digest, so a person agrees once.

- A requirement that two products share is one step, and it goes first. The order comes from what the releases require, not from the list.
- A product that is refused says so in its own entry of `plan.products`. The others are planned as if it had not been asked for.
- A step that is not done holds back the steps whose `requires` names it. They end as `skipped`; the rest goes on.
- Before each step the machine has to be as the plan saw it. A product that somebody changed in between is `skipped`, not installed over.

`status` and `plan` read the machine in one run, however long the list is, and `apply` reads it once more after each step.

### Read the answers

| Field | Values |
|---|---|
| `state.presence` | `installed`, `absent`, `unknown`. `unknown` means the machine or the command did not answer; `reason` says why |
| `state.update` | `current`, `available`, `held` (a newer version exists and a limit stops it), `unknown`, or `null` for an absent product |
| `plan.products[].action` | `install`, `update`, `noop`, `refused` with `refusal.code` and `refusal.reason` |
| `outcome.outcome` | `done`, `incomplete` (at least one step is not done), `plan-changed` |
| `outcome.steps[].outcome` | `done`, `failed`, `cancelled` (the machine has what it had), `refused` by the installer, `skipped`, `unknown` |

After every step the version is read from the machine. A step is `done` only when the machine has the planned version. When the installer was cut off and the version did change, or the machine stopped answering, the step is `unknown`: read the status and plan again.

The shapes are schemas in `stitchkit/products`, which is safe in a browser, so a contract can name them as outputs: `ProductStateSchema`, `ProductPlanSchema`, `ProductOutcomeSchema`, `ProductInstallEventSchema`.

### Choose the version

By default the plan takes the newest release. `versions` asks for exact ones, by product. `limits` says how far a product may go here, with a reason for a person:

```ts
await installer.plan({
  products: ['demo'],
  limits: { demo: { maxVersion: '1.1.0', reason: 'the server runs 1.1.0' } },
});
```

A product states the same limit about itself in its brief status, and the lower one counts. Limits apply to requirements too. An older version than the installed one is always refused.

### Read a private repository

Nothing has to be set. GitHub is asked without an account first; where it refuses, `gh` is asked, with the account the person signed in with (`gh auth login`). The signature is checked either way. When `gh` is missing or has no account, `latestReason` and the refusal of a plan say so. A release from before the product had these files is named as one that was made for another installer. `gh: false` never asks it, and `gh: '/path/to/gh'` names another one.

### Take a release from a folder

`source: { kind: 'folder', path: '/absolute/path' }` reads the same files from a folder: a build that is not published yet, or a release that this machine cannot read from GitHub. Signature, checksums and names are checked the same way, and nothing of the product is downloaded.

The folder may leave out files for other machines: those whose `platform` or `arch` in the manifest is neither the machine's own nor `any`. Everything that is in the folder is checked, for this machine or not. The architecture is that of the processor, so a Mac with Apple silicon needs `arm64` under Rosetta too.

### Install on another machine

A machine is one function: run this bash script there. It carries everything it needs.

```ts
import type { ProductMachine } from 'stitchkit/products/install';

const server: ProductMachine = {
  id: 'server-1',
  run: ({ script, signal, onOutput }) => runOverSsh('server-1', 'bash -s', { script, signal, onOutput }),
};
```

`run` answers the exit code and rejects when the script could not start, was stopped or the connection broke. A transport has codes of its own: `ssh` ends with 255 when the connection fails, and that is a rejection, not the script's exit code. Add `shareFolder` when a `folder` source must reach that machine; without it such a plan is refused. Who may change a machine, and in which order machines go, stays in the application.

### Try it without touching this machine

Give the local machine an empty home folder and a short `PATH`:

```ts
createLocalProductMachine({ env: { HOME: '/tmp/try-demo', PATH: '/usr/bin:/bin' } });
```

`HOME` alone is not enough: with the `PATH` of this process `status` finds the product that is already installed, and `plan` works from its version. Services of launchd and systemd belong to the user and not to the folder, so try a product with a service in a container or under another service name.

### What runs on the machine

The verified `install.sh` of the product runs as the user of the process, with the few variables an installer needs (`HOME`, `PATH`, locale, XDG folders, proxies). The rest of the application's environment does not reach it. Cancelling through `signal` sends TERM to the installer and everything it started, and KILL five seconds later.

`bun` is installed the same way when a release requires it, or on its own with `products: ['bun']`. When two releases require different versions of it, the higher one is taken. It goes to `~/.bun`; `bunLocation: 'system'` puts it in `/usr/local` for services. Bun signs its releases with no key an application could pin, so its archive is checked against the checksums published over HTTPS.

## Let a product update itself

An installed service can look for its own releases. `createProductUpdates` is one turn of that work: it looks when it is time, remembers what it learned and installs what is newer when the product says that nobody is disturbed. The schedule is the one of your service:

```ts
import { createManagedSchedule } from 'stitchkit/application';
import { createProductUpdates, productUpdateRecordFile } from 'stitchkit/products/install';
import { startDetachedCommand } from 'stitchkit/service-host/work';

const updates = createProductUpdates({
  record: productUpdateRecordFile(join(state, 'update.json')),
  installed: () => version,
  async latest() {
    const [demo] = await installer.status({ products: ['demo'] });
    if (!demo?.latestVersion) throw new Error(demo?.latestReason ?? 'The releases cannot be read');
    return { version: demo.latestVersion };
  },
  // Nobody has used the service for a minute. After a day a moment without work is enough.
  mayInstall: ({ waitedMs }) =>
    !isBusy() && (idleMs() >= 60_000 || waitedMs >= 24 * 3_600_000),
  async install() {
    await startDetachedCommand({
      ...{ executable: process.execPath, args: ['update', '--json'], envPolicy: 'ambient' },
      ...{ rights: 'own', outputPath: join(logs, 'update.log') },
    });
  },
  onEvent: ({ type, ...details }) => log.info(`update ${type}`, details),
});

createManagedSchedule({ id: 'updates', everyMs: 60_000, run: ({ signal }) => updates.run(signal) });
```

- **It looks every 15 minutes**, or every `lookEveryMs`, also across restarts: the time stands in the record. `look()` looks now, for example when the person has chosen another source.
- **`mayInstall` is asked at every turn** and gets `waitedMs`, how long this installation has known the release. A fleet that watches a release on one machine first lets the others wait with it.
- **An installation is written down before it starts**, because it usually ends the service. When the previous version comes back, it does not try the same release again for 6 hours, or `retryMs`. A newer one is not held back by that.
- **`install` may finish later**, as here, in a process that outlives the service. Then your `update` command writes why it failed: `record.write({ attempt: { version, at, problem } })`.
- **`installed` answers `null`** when the file of the program is gone. The service still runs from memory and could not start again, so any release is installed.

`record.read()` is what a status or a settings page shows: `latest`, `seenAt`, `checkedAt`, `problem` and `attempt`. A look that fails keeps the version from before and names the problem. The shape is `ProductUpdateRecordSchema` of `stitchkit/products`, which is safe in a browser.

## Release a product by the contract

### Describe it

Export the description from a small entry of the product's own package, for example `demo/product`:

```ts
import type { ProductDescription } from 'stitchkit/products';

export const product = {
  id: 'demo',
  label: 'Demo',
  repository: 'example/demo',
  command: 'demo',
  publicKeys: { 'demo-2026': '-----BEGIN PUBLIC KEY-----\n…\n-----END PUBLIC KEY-----' },
} satisfies ProductDescription;
```

`command` is one name, or one for each system where they differ: `{ darwin: 'democtl', linux: 'demo-agent' }`. `productCommand(product, 'linux')` gives the name for one of them.

Two products in one repository need different tags. The second one names what its tags start with, `tagPrefix: 'agent-v'` for `agent-v1.2.0`, and is not published as the latest release. Its newest version is that of its highest tag that has a release: a tag is sent first and the release is opened last, so the five newest tags are looked at.

### Publish these files

A GitHub Release tagged `v<version>`, or `<tagPrefix><version>`, holds this set, and a folder holds the same without the files its machine does not need:

| File | Content |
|---|---|
| `manifest.json` | `ProductReleaseManifestSchema`: `schema: "stitch-release/1"`, `tool`, `version`, `builtAt`, `requires`, `assets` |
| `SHA256SUMS` | the checksum of every file, `manifest.json` and `install.sh` included |
| `SHA256SUMS.sig` | a raw 64-byte Ed25519 signature over `SHA256SUMS`, or two in a row |
| `install.sh` | the installer |

`requires` lists `{ tool, version }` with the lowest version that will do; Bun is installed in exactly that version when it is missing or older. `assets` lists every file except the first three. `platform` is `darwin` or `linux`, `arch` is `arm64` or `x64`, and either may be `any`: by these two a folder is checked for what its machine needs.

**Change a key** by naming both keys in `publicKeys` and signing each release with both. An application built before the change verifies the old signature, a newer one either. A reader written before this contract takes a signature of exactly 64 bytes, so sign twice only when no such reader is left. Drop the old key once those applications are updated. Two signatures do not revoke a stolen key: that needs a new description in every application.

### Write `install.sh`

- It takes `--version`, `--pubkey <file>`, `--no-install-bun`, `--json` and `--from <folder>`, and asks nothing.
- It verifies the signature against `--pubkey`, trying each 64 bytes of `SHA256SUMS.sig`, and then every checksum. With `--from`, a file for another machine may be missing; one that is there has to match.
- It installs and updates alike, never to an older version, one at a time, and an interruption leaves the previous version working.
- If the product's service was running, it restarts it.
- With `--json` its last line of stdout is `ProductInstallReportSchema`. An installer that can put the version from before back says `returned`, not `updated`: an update never goes to an older version, and whoever reads the report tells the two apart by this word. The last line of stderr is the reason of a failure: a person reads it as it is, so write a sentence without the name of the script before it.
- It exits with `0` done, `1` failed, `2` refused by a rule, `3` network, signature or checksum (`PRODUCT_INSTALLER_EXIT`).

### Answer `status --brief --json`

One line, exit code `0` in every state, no sign-in: `ProductBriefStatusSchema`. Fields of your own may stand beside the common ones. A product that does not answer it yet is still found through `--version`, with `status: null`.

A program without a background process takes the ready command:

```ts
import { createCli, defineStatusCommand, profileServers } from 'stitchkit/cli'

defineStatusCommand({
  tool: 'demo-tool',
  version: '1.4.0',
  build: { kind: 'release', commit: '0f3a9c1', at: '2026-12-26T10:00:00.000Z' },
  servers: () => profileServers(profiles, { url: (one) => one.url, key: (one) => one.apiKey }),
  mcp: (servers) =>
    servers.flatMap(({ name, url }) =>
      url ? [{ name: 'demo-tool', server: name, at: { url: `${url}/mcp` } }] : [],
    ),
})
```

```json
{
  "tool": "demo-tool", "version": "1.4.0", "configured": true,
  "daemonState": "not-applicable", "update": null,
  "build": { "kind": "release", "commit": "0f3a9c1", "at": "2026-12-26T10:00:00.000Z" },
  "servers": [
    { "name": "dev", "url": "https://dev.example.com", "key": "absent", "selected": false },
    { "name": "prod", "url": "https://example.com", "key": "kept", "selected": true }
  ],
  "mcp": [{ "name": "demo-tool", "server": "prod", "at": { "url": "https://example.com/mcp" } }]
}
```

- A program with a service has a `status` of its own. It puts `build`, `servers` and `mcp` into it, and `profileServers` reads the servers for it too.
- `build.kind` is `development` for one made from a working tree, whatever the version says.
- `key` says whether one is kept here: `kept`, `absent`, or `unknown` when the profile cannot be read. The key goes nowhere. Whether the server accepts it is not known, so do not write that it works.
- No profile, several without a chosen one and a broken one are answers. `problem` says why in one sentence, without the path and without the words of the file. Do not put the text of an error into it.
- The program must not resolve a profile or ask a server before this command, as it does not for `login`.

### Say that the program is here

A program that shows what is installed on a machine reads a folder with one file for each. A program puts its own file there, and `uninstall` takes it away:

```ts
import { createCli, defineRegisterCommand, defineUninstallCommand } from 'stitchkit/cli'

const installed = {
  directory: programsFolder,
  id: 'demo-tool',
  name: 'Demo Tool',
  program: isCompiled ? process.execPath : null,
}
const commands = [
  defineRegisterCommand(installed),                               // demo-tool register-program
  defineUninstallCommand({                                        // demo-tool uninstall
    ...installed,
    links: ['demo'],
    update: { backupPath: `${process.execPath}.previous`, partialPath, statePath },
    keeps: [configFolder],
  }),
]
```

The person starts neither the first command nor a wrapper of it: the installer and the update do.

```ts
createCliDistributionRoutes({ root, name: 'demo-tool', trust, afterInstall: ['register-program'] })
renderCliInstaller({ manifest, afterInstall: ['register-program'] })  // a route of your own
await applyCliUpdate({ asset, manifest, trust, afterInstall: ['register-program'] })
```

- The installed program is started once its file is in place, with a closed input and without steps. If it refuses, the installation stands: the script writes a note, and an update answers with `afterInstallProblem`. A build from before this command refuses it, and nothing breaks.
- The command must not resolve a profile or ask a server, as `login` does not.
- `program` is `null` for a program that runs from source. Then nothing is registered and nothing can be removed.
- `uninstall` takes the entry away, removes the file of the program and names the folders in `keeps` that stay. Profiles with their keys are among them.
- `links` are its other names, beside the program or by a whole path. Only a link that leads to this program is removed.
- `update` is what the updates leave: the `backupPath` and `partialPath` you give to `applyCliUpdate`, and the file where the program remembers when it looked. `removed` in the answer lists what is gone.
- The folder belongs to the program that reads it, so its path comes from there. It need not be there yet: `registerProgram` makes the folder, and whoever is installed later finds the programs that were first. `unregisterProgram` removes the folder, and the one around it, when nothing else is in them.

An installer of your own calls the functions:

```ts
import { registerProgram, unregisterProgram } from 'stitchkit/products/install'

const place = { directory: programsFolder, id: 'demo-tool' }
const entry = registerProgram(place, { name: 'Demo Tool', command: [installedPath] })
if (entry.status === 'failed') console.error(`note: ${entry.reason}`)

unregisterProgram(place, installedPath) // { status: 'removed' }
```

- A list that cannot be read or written is the answer `{ status: 'failed', reason }`, so an installation does not stop in the middle because of it. Print the reason and go on. Only a mistake in the arguments throws: a path that is not whole, or an id that is none.
- `command` is the program by its whole path. Whoever reads the list adds `status --brief --json` or `shown` to it. The version and the servers are not in the file: they change, and the program knows them.
- `socket` and `icon` are for a program that has them. With a `socket` the number of the [contract with its host](./program-host.md) is written too.
- `app` is the bundle identifier of its Mac app, `brand` the service it works with by a short name such as `telegram`, `project` the project it belongs to, `tells` and `capabilities` are words its host knows, and `service` is the descriptor of a service of its own. The file is replaced whole, so give them every time.
- A second call renews the file and never makes another. `unregisterProgram` leaves a file that names another program.
