/**
 * Every published entrypoint, once.
 *
 * Which entries exist, where their source is, and whether the package promises
 * each one works in a browser. Six places used to answer that last question
 * independently — two build scripts, the `exports` map, the maturity table in
 * the guide, the consumer-lane matrix and the reference-coverage walk — and they
 * drifted, in both directions:
 *
 *   - `stitchkit/remote` was sold by the guide as "browser and server, stable"
 *     while it sat in the server lane, so no gate ever checked the promise. Moving
 *     it reached the lane and the guide and still missed the matrix.
 *   - `stitchkit/declaration` is built for the browser and exercised for Bun.
 *
 * Both were found by a reviewer, not by a gate, because there was nothing for a
 * gate to compare against. This is that thing.
 */
export const ENTRYPOINTS = [
  { subpath: '.', source: 'src/entrypoints/index.ts', browser: true },
  { subpath: './http', source: 'src/entrypoints/http.ts', browser: true },
  {
    subpath: './unix-client',
    source: 'src/entrypoints/unix-client.ts',
    browser: false,
  },
  { subpath: './realtime', source: 'src/entrypoints/realtime.ts', browser: true },
  { subpath: './device-relay', source: 'src/entrypoints/device-relay.ts', browser: true },
  { subpath: './live', source: 'src/entrypoints/live.ts', browser: true },
  { subpath: './react', source: 'src/entrypoints/react.ts', browser: true },
  {
    subpath: './react/keyboard',
    source: 'src/entrypoints/react/keyboard.ts',
    browser: true,
  },
  {
    subpath: './react/keyboard/testing',
    source: 'src/entrypoints/react/keyboard/testing.ts',
    browser: false,
  },
  { subpath: './tools', source: 'src/entrypoints/tools.ts', browser: false },
  { subpath: './tools/mcp', source: 'src/entrypoints/tools/mcp.ts', browser: false },
  { subpath: './tools/agent', source: 'src/entrypoints/tools/agent.ts', browser: false },
  {
    subpath: './tools/toolkit',
    source: 'src/entrypoints/tools/toolkit.ts',
    browser: false,
  },
  {
    subpath: './tools/contract',
    source: 'src/entrypoints/tools/contract.ts',
    browser: true,
  },
  {
    subpath: './tools/invoker',
    source: 'src/entrypoints/tools/invoker.ts',
    browser: false,
  },
  {
    subpath: './tools/connections',
    source: 'src/entrypoints/tools/connections.ts',
    browser: false,
  },
  { subpath: './cli', source: 'src/entrypoints/cli.ts', browser: false },
  { subpath: './cli/publish', source: 'src/entrypoints/cli/publish.ts', browser: false },
  { subpath: './remote', source: 'src/entrypoints/remote.ts', browser: true },
  { subpath: './contract', source: 'src/entrypoints/contract.ts', browser: true },
  { subpath: './primitives', source: 'src/entrypoints/primitives.ts', browser: true },
  {
    subpath: './primitives/errors',
    source: 'src/entrypoints/primitives/errors.ts',
    browser: true,
  },
  { subpath: './streams', source: 'src/entrypoints/streams.ts', browser: true },
  { subpath: './handler', source: 'src/entrypoints/handler.ts', browser: true },
  { subpath: './server', source: 'src/entrypoints/server.ts', browser: false },
  {
    subpath: './observability',
    source: 'src/entrypoints/observability.ts',
    browser: false,
  },
  {
    subpath: './agent-runtime',
    source: 'src/entrypoints/agent-runtime.ts',
    browser: false,
  },
  {
    subpath: './agent-runtime/sandbox',
    source: 'src/entrypoints/agent-runtime/sandbox.ts',
    browser: false,
  },
  {
    subpath: './agent-runtime/testing',
    source: 'src/entrypoints/agent-runtime/testing.ts',
    browser: false,
  },
  {
    subpath: './agent-runtime/harness',
    source: 'src/entrypoints/agent-runtime/harness.ts',
    browser: false,
  },
  {
    subpath: './agent-runtime/coding-tools',
    source: 'src/entrypoints/agent-runtime/coding-tools.ts',
    browser: false,
  },
  {
    subpath: './agent-runtime/browser',
    source: 'src/entrypoints/agent-runtime/browser.ts',
    browser: true,
  },
  {
    subpath: './agent-runtime/react',
    source: 'src/entrypoints/agent-runtime/react.ts',
    browser: true,
  },
  {
    subpath: './agent-runtime/realtime',
    source: 'src/entrypoints/agent-runtime/realtime.ts',
    browser: false,
  },
  {
    subpath: './agent-runtime/openrouter',
    source: 'src/entrypoints/agent-runtime/openrouter.ts',
    browser: false,
  },
  {
    subpath: './agent-runtime/openai',
    source: 'src/entrypoints/agent-runtime/openai.ts',
    browser: false,
  },
  {
    subpath: './agent-runtime/anthropic',
    source: 'src/entrypoints/agent-runtime/anthropic.ts',
    browser: false,
  },
  {
    subpath: './agent-runtime/ai-sdk',
    source: 'src/entrypoints/agent-runtime/ai-sdk.ts',
    browser: false,
  },
  {
    subpath: './agent-executor',
    source: 'src/entrypoints/agent-executor.ts',
    browser: false,
  },
  {
    subpath: './agent-executor/acp',
    source: 'src/entrypoints/agent-executor/acp.ts',
    browser: false,
  },
  {
    subpath: './agent-executor/claude',
    source: 'src/entrypoints/agent-executor/claude.ts',
    browser: false,
  },
  {
    subpath: './agent-executor/claude-sdk',
    source: 'src/entrypoints/agent-executor/claude-sdk.ts',
    browser: false,
  },
  {
    subpath: './agent-executor/codex',
    source: 'src/entrypoints/agent-executor/codex.ts',
    browser: false,
  },
  {
    subpath: './agent-executor/testing',
    source: 'src/entrypoints/agent-executor/testing.ts',
    browser: false,
  },
  {
    subpath: './agent-executor/testing/claude-sdk',
    source: 'src/entrypoints/agent-executor/testing/claude-sdk.ts',
    browser: false,
  },
  {
    subpath: './agent-runtime/postgres',
    source: 'src/entrypoints/agent-runtime/postgres.ts',
    browser: false,
  },
  {
    subpath: './agent-runtime/sqlite/bun',
    source: 'src/entrypoints/agent-runtime/sqlite/bun.ts',
    browser: false,
  },
  {
    subpath: './agent-runtime/sqlite/node',
    source: 'src/entrypoints/agent-runtime/sqlite/node.ts',
    browser: false,
  },
  { subpath: './application', source: 'src/entrypoints/application.ts', browser: true },
  {
    subpath: './application/admission',
    source: 'src/entrypoints/application/admission.ts',
    browser: true,
  },
  {
    subpath: './application/grammy',
    source: 'src/entrypoints/application/grammy.ts',
    browser: false,
  },
  {
    subpath: './application/opentelemetry',
    source: 'src/entrypoints/application/opentelemetry.ts',
    browser: false,
  },
  {
    subpath: './application/directory-inbox',
    source: 'src/entrypoints/application/directory-inbox.ts',
    browser: false,
  },
  {
    subpath: './application/diagnostic-journal',
    source: 'src/entrypoints/application/diagnostic-journal.ts',
    browser: false,
  },
  { subpath: './testing', source: 'src/entrypoints/testing.ts', browser: false },
  {
    subpath: './testing/macos',
    source: 'src/entrypoints/testing/macos.ts',
    browser: false,
  },
  {
    subpath: './testing/systemd',
    source: 'src/entrypoints/testing/systemd.ts',
    browser: false,
  },
  { subpath: './process', source: 'src/entrypoints/process.ts', browser: false },
  {
    subpath: './process/bootstrap',
    source: 'src/entrypoints/process/bootstrap.ts',
    browser: false,
  },
  {
    subpath: './files/packaging',
    source: 'src/entrypoints/files/packaging.ts',
    browser: false,
  },
  {
    subpath: './files/atomic',
    source: 'src/entrypoints/files/atomic.ts',
    browser: false,
  },
  { subpath: './files', source: 'src/entrypoints/files.ts', browser: false },
  { subpath: './spend', source: 'src/entrypoints/spend.ts', browser: false },
  {
    subpath: './spend/testing',
    source: 'src/entrypoints/spend/testing.ts',
    browser: false,
  },
  { subpath: './products', source: 'src/entrypoints/products.ts', browser: true },
  {
    subpath: './products/install',
    source: 'src/entrypoints/products/install.ts',
    browser: false,
  },
  {
    subpath: './local-service',
    source: 'src/entrypoints/local-service.ts',
    browser: false,
  },
  {
    subpath: './local-service/contract',
    source: 'src/entrypoints/local-service/contract.ts',
    browser: true,
  },
  { subpath: './program', source: 'src/entrypoints/program.ts', browser: false },
  {
    subpath: './program/folders',
    source: 'src/entrypoints/program/folders.ts',
    browser: false,
  },
  {
    subpath: './service-host',
    source: 'src/entrypoints/service-host.ts',
    browser: false,
  },
  {
    subpath: './service-host/macos',
    source: 'src/entrypoints/service-host/macos.ts',
    browser: false,
  },
  {
    subpath: './service-host/macos/contract',
    source: 'src/entrypoints/service-host/macos/contract.ts',
    browser: true,
  },
  {
    subpath: './service-host/work',
    source: 'src/entrypoints/service-host/work.ts',
    browser: false,
  },
  { subpath: './telegram', source: 'src/entrypoints/telegram.ts', browser: false },
  {
    subpath: './telegram/grammy',
    source: 'src/entrypoints/telegram/grammy.ts',
    browser: false,
  },
  {
    subpath: './telegram/html',
    source: 'src/entrypoints/telegram/html.ts',
    browser: true,
  },
  {
    subpath: './telegram/voice',
    source: 'src/entrypoints/telegram/voice.ts',
    browser: true,
  },
  {
    subpath: './telegram/screens',
    source: 'src/entrypoints/telegram/screens.ts',
    browser: false,
  },
  { subpath: './tracking', source: 'src/entrypoints/tracking.ts', browser: true },
  {
    subpath: './tracking/contract',
    source: 'src/entrypoints/tracking/contract.ts',
    browser: true,
  },
  {
    subpath: './tracking/performance',
    source: 'src/entrypoints/tracking/performance.ts',
    browser: true,
  },
  {
    subpath: './tracking/user-agent',
    source: 'src/entrypoints/tracking/user-agent.ts',
    browser: true,
  },
  { subpath: './release', source: 'src/entrypoints/release.ts', browser: true },
  {
    subpath: './tracking/server',
    source: 'src/entrypoints/tracking/server.ts',
    browser: false,
  },
  { subpath: './geo', source: 'src/entrypoints/geo.ts', browser: false },
  { subpath: './geo/contract', source: 'src/entrypoints/geo/contract.ts', browser: true },
  {
    subpath: './spoken-commands',
    source: 'src/entrypoints/spoken-commands.ts',
    browser: true,
  },
  { subpath: './fields', source: 'src/entrypoints/fields.ts', browser: true },
  {
    subpath: './program-host',
    source: 'src/entrypoints/program-host.ts',
    browser: true,
  },
  { subpath: './xlsx', source: 'src/entrypoints/xlsx.ts', browser: true },
  { subpath: './oauth', source: 'src/entrypoints/oauth.ts', browser: true },
  { subpath: './voice', source: 'src/entrypoints/voice.ts', browser: true },
  {
    subpath: './voice/deepgram',
    source: 'src/entrypoints/voice/deepgram.ts',
    browser: false,
  },
  {
    subpath: './voice/elevenlabs',
    source: 'src/entrypoints/voice/elevenlabs.ts',
    browser: false,
  },
  { subpath: './sync', source: 'src/entrypoints/sync.ts', browser: true },
  {
    subpath: './sync/postgres',
    source: 'src/entrypoints/sync/postgres.ts',
    browser: false,
  },
  { subpath: './postgres', source: 'src/entrypoints/postgres.ts', browser: false },
  { subpath: './env', source: 'src/entrypoints/env.ts', browser: true },
  { subpath: './env/file', source: 'src/entrypoints/env/file.ts', browser: false },
  { subpath: './google', source: 'src/entrypoints/google.ts', browser: false },
  { subpath: './apple', source: 'src/entrypoints/apple.ts', browser: false },
  { subpath: './declaration', source: 'src/entrypoints/declaration.ts', browser: true },
  { subpath: './ai', source: 'src/entrypoints/ai.ts', browser: true },
  {
    subpath: './ai/openrouter',
    source: 'src/entrypoints/ai/openrouter.ts',
    browser: false,
  },
  { subpath: './node', source: 'src/entrypoints/node.ts', browser: false },
];

/**
 * Executables the package installs. Not import surfaces: they are absent from
 * `exports` on purpose, so the entry/exports agreement above stays exact — but
 * they are still built, and `bin` must still agree with this list, which is what
 * the manifest gate checks.
 */
export const BINARIES = [
  { name: 'stitchkit', source: 'src/entrypoints/bin/upgrade-cli.ts' },
];

/** Source files, in declaration order — what `bun build` is handed. */
export const SOURCES = [
  ...ENTRYPOINTS.map((entry) => entry.source),
  ...BINARIES.map((binary) => binary.source),
];

/** The subset the package promises a browser can import. */
export const BROWSER_SOURCES = ENTRYPOINTS.filter((entry) => entry.browser).map(
  (entry) => entry.source,
);

/** `dist` path for an entry source: src/entrypoints/live.ts → entrypoints/live.js. */
export const distOf = (source) => source.replace(/^src\//, '').replace(/\.tsx?$/, '.js');
