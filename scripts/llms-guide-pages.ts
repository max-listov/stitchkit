/** Every guide page in reading order, with the title and summary `llms.txt` gives it. */
export const GUIDE: Array<[file: string, title: string, desc: string]> = [
  [
    'getting-started.md',
    'Getting started',
    'install, entrypoints, and a first contract → server → client app',
  ],
  [
    'release.md',
    'Release',
    'stitchkit/release — the page reloads onto the release it was built for: build marker, X-Build-Id header, socket event, reload policy, the deploy signal',
  ],
  [
    'tracking.md',
    'Visitor tracking',
    'stitchkit/tracking — the browser client, outbox, page-leave beacon, attribution; stitchkit/tracking/server — dispositions and the visit lease over your store',
  ],
  [
    'contracts.md',
    'Contracts',
    'every endpoint field — method, path, params/input/output, scope, expose, meta, multipart',
  ],
  [
    'server.md',
    'HTTP server',
    'createServer/createHandler, implement, lifecycle hooks, raw routes + raw-response endpoints + helpers, scopePrefixes, serveFile, primitives',
  ],
  [
    'client.md',
    'Typed client',
    'createClient/createHttpClient, the typed call surface, scoped clients, SSE',
  ],
  [
    'mcp-and-agents.md',
    'MCP & agents',
    'contracts as MCP tools (createMcpHandler) and AI-agent tools (mountAgent); tool lifecycle, extend, identity, a separate tool answer (withToolView)',
  ],
  [
    'agent-runtime.md',
    'Agent application runtime',
    'optional durable history, prompt/model composition, stream loop, coordination, fencing and events',
  ],
  [
    'agent-composition.md',
    'Agent composition',
    'tool factories, authorized realtime control, shared React views and exact-run behavior checks',
  ],
  [
    'application-kernel.md',
    'Managed application kernel',
    'process-local resources, readiness, admission, schedules, projections and optional provider adapters',
  ],
  [
    'sandbox.md',
    'Optional process sandbox',
    'Linux Bubblewrap sessions, durable workspace reconnect, network policy and host credential brokering',
  ],
  [
    'native-io.md',
    'Native IO',
    'finite commands, durable atomic publication and strict trusted-root file reads',
  ],
  [
    'primitives.md',
    'Generic application primitives',
    'lifecycle transitions, owner scope, permissions, exact money and quantities, deadlines, audit, delivery and exports — declared, not persisted',
  ],
  [
    'application-migration-recipes.md',
    'Application migration recipes',
    'executable database, poller, queue-consumer and operational publishing cutovers',
  ],
  ['cli.md', 'CLI', 'contracts as a command-line program'],
  [
    'realtime.md',
    'Realtime',
    'Socket.IO server/client wrappers, handshake auth, the cache bridge, a raw WebSocket lane',
  ],
  [
    'live.md',
    'Live data',
    'defineEvents beside the contract, watched reads shared by every subscriber, keyspaces with authoritative memory, and the trust fence',
  ],
  [
    'auth-and-errors.md',
    'Auth & errors',
    'scopes, createAuthHook, JWT/cookies, the AppError model, the stitch error-code registry',
  ],
  [
    'oauth.md',
    'OAuth & OpenID Connect',
    'browser Authorization Code + PKCE transactions and the optional Google OIDC server adapter',
  ],
  [
    'observability.md',
    'Observability',
    'request and tool-call observability, W3C trace context, createObservability',
  ],
  [
    'spend.md',
    'Spend',
    'the spend gateway for paid model APIs, the spooled ledger, receipts, reconciliation and the coverage guard',
  ],
  [
    'testing-and-deployment.md',
    'Testing & deployment',
    'in-process testing; deploying on Bun and on Node (serveNode)',
  ],
  [
    'multi-tenant.md',
    'Multi-tenant',
    'a /tenants/:id/… scenario end-to-end — scopePrefixes, scoped client, extend',
  ],
  [
    'frontend-integrations.md',
    'Frontend integrations',
    'React Router resource routes and a separate Vite development proxy',
  ],
  [
    'react.md',
    'React Query policy',
    'request-local SSR clients, a browser singleton and ApiError retry rules',
  ],
  [
    'keyboard.md',
    'Keyboard layers and list zones',
    'stitchkit/react/keyboard — which part of a screen gets a key: ordered layers, one Escape per level, list zones that move real focus',
  ],
  [
    'voice.md',
    'Voice',
    'stitchkit/voice — sentences cut while a reply streams, the text a voice reads, a speech queue that synthesises ahead and stops on interruption',
  ],
  [
    'spoken-commands.md',
    'Spoken commands',
    'stitchkit/spoken-commands — what a product can be asked for by voice: commands with live names beside the function that runs them, one contract for every product, refusals with a code',
  ],
  [
    'program-host.md',
    'A program and its host',
    'stitchkit/program-host — a program in which agents work answers its host: actions, questions with Touch ID or a phone, lasting permissions, brought messages and cards; the schemas of both sides, strict and lenient',
  ],
  [
    'fields.md',
    'Fields and values',
    'stitchkit/fields — seven types of a value, the fields a person describes for them at the top of a file with every mistake told by its place, a value read by its field without a loss',
  ],
  [
    'sync.md',
    'Sync',
    'stitchkit/sync and stitchkit/sync/postgres — the outbox decision, pending edits over remote rows, tombstones, the cursor session, an open outcome vocabulary; versions that commit in order, a change ledger and a feed inside your transaction; SQLite migrations',
  ],
  [
    'telegram.md',
    'Telegram bots',
    'stitchkit/telegram — the journal, one outbound budget per token and its grammY transformer, widgets (stitchkit/telegram/grammy), the operator channel, resumable broadcasts, local Bot API files, webhook ownership and durable update intake, message markup (stitchkit/telegram/html), voice waveforms (stitchkit/telegram/voice); the bot as application resources',
  ],
  [
    'telegram-screens.md',
    'Telegram screens',
    'stitchkit/telegram/screens — a bot menu as declared screens: typed paths, actions and input, messages reconciled in place, state in a StorageAdapter, a test chat',
  ],
  [
    'env.md',
    'Environment',
    'stitchkit/env — the environment declared once as Zod schemas, one module for the server and the browser bundle, loaded without writing process.env, refused with every problem at once, overridden in tests through a handle, values of the place brought to the browser by the page',
  ],
  [
    'geo.md',
    'GeoIP',
    'stitchkit/geo — a server-only managed reader, three observable states and last-known-good generation reloads',
  ],
  [
    'xlsx.md',
    'XLSX',
    'stitchkit/xlsx — a workbook from rows and typed columns, with no dependency and no formula in the file',
  ],
  [
    'products.md',
    'Installing products',
    'stitchkit/products and stitchkit/products/install — install, update and read products that release by one signed contract, on this machine or another: a plan with a digest, an outcome read back from the machine, and how a product releases',
  ],
  [
    'local-service.md',
    'Local services',
    'a service on the owner’s machine that other programs call: clients with keys and policies, one execution for a repeated command, a journal of calls',
  ],
  [
    'program.md',
    'Folders and settings',
    'stitchkit/program — where an installed program keeps its files on Linux and macOS, settings described once and changed by a command or a window, and the move out of older folders',
  ],
  [
    'upgrading.md',
    'Upgrading',
    'moving a project across stitchkit versions; how breaking changes are marked',
  ],
  [
    'declaration.md',
    'Project declaration',
    'the optional machine-readable statement a repository makes about itself — identity, roles, build, requirements, release steps and the names of the values a deployment supplies',
  ],
  [
    'ai-gateway.md',
    'AI Gateway',
    'stitchkit/ai and stitchkit/ai/openrouter — three-layer capability-based model routing (Provider -> Capability -> Task Route) for tts, stt and text with honest cost metadata, fail-closed routing and metadata-driven parameter validation',
  ],
];
