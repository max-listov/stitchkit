# StitchKit Local Service

One process on the owner's machine that other programs call over a private
socket: from TypeScript, Swift, a command line or an AI agent. It opens no port.

The product here is a table of switches. Replace `packages/core/src/switches.ts`
and the state in `packages/shared/src/contract.ts` with what your service holds.

## Start

```bash
cp .env.example .env
bun run dev
```

In another terminal:

```bash
bun run cli list_switches
bun run cli set_switch --name desk --on   # refused: the owner has not allowed it
bun run cli owner_overview                # shows the question and its id
bun run cli owner_allow --id <id>
bun run cli set_switch --name desk --on
```

To run a second copy beside the real one, set another `STATE_DIR` in `.env`.

## Call it from another product

```ts
import { createAppClient } from '@app/sdk';

const app = createAppClient({ name: 'wall-panel', policy: { control: true } });
const sent = await app.set({ name: 'desk', on: true }); // 'answered', or 'unknown' after a break
```

`bun run sdk:pack` writes the archive of `@app/sdk` to `dist/sdk`, after it has
installed, imported and typechecked it in an empty project. Install that archive
in the other project, or publish it. What the client can do is in
`packages/shared/README.md`, which is also the README of the package. The command
line and the MCP server here use the same client.

An agent gets the same operations with `bun run cli mcp`. The owner's operations
are never tools of an agent.

## Shape

- `packages/shared` — both contracts, the paths and the client of other programs.
  `src/sdk.ts` is the entry of `@app/sdk`: what is exported there, others can use.
- `packages/shared/scripts/sdk-consumer-probe.ts` — the calls others rely on; `sdk:pack` checks them.
- `packages/core/src/switches.ts` — the product.
- `packages/core/src/access.ts` — programs, their policies, command receipts, the journal.
- `packages/core/src/program-service.ts` — what programs may do, over `service.sock`.
- `packages/core/src/owner-service.ts` — what the owner decides, over `owner.sock`.
- `packages/core/src/serve.ts` — starts and stops all of it.
- `packages/core/src/cli.ts` — `serve`, `mcp` and every operation as a command.
- `macos/` — the signed apps: the service and the owner's place in the menu bar.

Call `command.sent()` right before you talk to a device. After a crash it is the
only thing that tells "nothing happened" from "nobody knows".

## On a Mac

```bash
bun run mac install     # build, sign and start the service; also the update
bun run mac app         # build, sign and open the menu bar app
bun run mac status
bun run mac restart
bun run mac stop        # until `restart`, `install` or the next login
bun run mac uninstall   # data, keys and the log stay
```

This needs Apple's command line tools and a Developer ID certificate. Replace
`com.example` in `packages/shared/src/identity.ts` with your own prefix first.

The installed service accepts the owner's calls only from the menu bar app, signed
by the same developer. `bun run cli owner_…` is then refused. In development every
program of your user may call them.

If you do not want the menu bar app, delete `macos/App` and the `app` command.

## Commands

```bash
bun run check      # types
bun run lint
bun test packages
bun run build      # dist/service, one file with everything in it
bun run sdk:pack   # dist/sdk, the client for other products
```
