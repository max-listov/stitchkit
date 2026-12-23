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

### Take a release from a folder

`source: { kind: 'folder', path: '/absolute/path' }` reads the same files from a folder: a build that is not published yet, or a product whose repository is private. Signature, checksums and names are checked the same way, and nothing of the product is downloaded.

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

### Publish these files

A GitHub Release tagged `v<version>` holds this set, and a folder holds the same without the files its machine does not need:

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
- With `--json` its last line of stdout is `ProductInstallReportSchema`. The last line of stderr is the reason of a failure: a person reads it as it is, so write a sentence without the name of the script before it.
- It exits with `0` done, `1` failed, `2` refused by a rule, `3` network, signature or checksum (`PRODUCT_INSTALLER_EXIT`).

### Answer `status --brief --json`

One line, exit code `0` in every state, no sign-in: `ProductBriefStatusSchema`. Fields of your own may stand beside the common ones. A product that does not answer it yet is still found through `--version`, with `status: null`.
