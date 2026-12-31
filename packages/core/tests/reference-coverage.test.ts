/**
 * Guard: every public export is documented in `docs/api/reference.md`.
 *
 * `reference.md` is the source `scripts/gen-llms.ts` turns into `llms.txt` /
 * `llms-full.txt` — the map a consumer's agent reads. An export missing from
 * the reference is invisible to that agent even though it ships. This scans the
 * real entrypoint modules for their export names and asserts each appears as a
 * backticked token somewhere in the reference, so the doc can never silently
 * fall behind the surface again.
 */

import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import ts from '@typescript/typescript6';
import { z } from 'zod';
// @ts-expect-error — the manifest is plain ESM shared by the build and the gates.
import { ENTRYPOINTS as RAW_MANIFEST } from '../entrypoints.mjs';
// @ts-expect-error — the matrix is plain ESM shared by the consumer lane and its gates.
import { OPTIONAL_PEER_MATRIX } from '../scripts/consumer-lane/optional-peer-matrix.mjs';
import { shaped } from './support/narrow';

const MANIFEST = shaped(
  RAW_MANIFEST,
  z.array(
    z.looseObject({ subpath: z.string(), source: z.string(), browser: z.boolean() }),
  ),
);

const SRC = `${import.meta.dir}/../src`;
const REFERENCE = `${import.meta.dir}/../../../docs/api/reference.md`;
const SURFACE_SNAPSHOT = `${import.meta.dir}/fixtures/public-surface.json`;
const PRODUCERS_SNAPSHOT = `${import.meta.dir}/fixtures/public-surface-producers.json`;

/**
 * The public entrypoints, mapped to their source module — from the manifest.
 *
 * This used to be a literal map maintained beside the build scripts, the
 * exports map, the guide table and the consumer-lane matrix. The tests below
 * already caught three of the ways those five could disagree; they could not
 * catch the sixth, which is the one that shipped: an entry promised browser-safe
 * by the guide and built on the server lane, where no gate looked at it.
 */
const ENTRYPOINTS: Record<string, string> = Object.fromEntries(
  MANIFEST.map((entry) => [
    entry.subpath === '.' ? 'stitchkit' : `stitchkit/${entry.subpath.slice(2)}`,
    entry.source.replace(/^src\//, ''),
  ]),
);

describe('the published entrypoint list is one list', () => {
  // Three drifts are possible and none of them fails a build: an export added
  // to package.json and nowhere else, an entrypoint missing from the map this
  // file walks, and a row in the guide that never got a maturity. Each one is
  // invisible to review and cheap to catch here.
  const packageJson: unknown = JSON.parse(
    readFileSync(join(SRC, '../package.json'), 'utf8'),
  );
  const published = Object.keys(
    shaped(packageJson, z.looseObject({ exports: z.record(z.string(), z.unknown()) }))
      .exports,
  )
    .filter((key) => key.startsWith('.'))
    .map((key) => (key === '.' ? 'stitchkit' : `stitchkit/${key.slice(2)}`));

  test('every published export is covered by the reference walk', () => {
    expect(published.filter((entry) => !(entry in ENTRYPOINTS))).toEqual([]);
    expect(
      Object.keys(ENTRYPOINTS).filter((entry) => !published.includes(entry)),
    ).toEqual([]);
  });

  test('a browser-safe entry says so in the guide, and a server-only one does not', () => {
    const guide = readFileSync(
      join(SRC, '../../../docs/guide/getting-started.md'),
      'utf8',
    );
    const rows = new Map(
      [...guide.matchAll(/^\| `(stitchkit(?:\/[\w-]+)*)` \|([^|]*)\|/gm)].map((row) => [
        row[1] ?? '',
        row[2] ?? '',
      ]),
    );
    // The drift this exists for shipped: `stitchkit/remote` was sold here as
    // "browser and server, stable" while it was built on the server lane, so no
    // gate ever bundled it for a browser. The guide made a promise the build did
    // not keep, and nothing compared the two.
    const wrong = MANIFEST.filter((entry) => {
      const name =
        entry.subpath === '.' ? 'stitchkit' : `stitchkit/${entry.subpath.slice(2)}`;
      const cell = rows.get(name) ?? '';
      return entry.browser !== /browser/i.test(cell);
    }).map((entry) => entry.subpath);
    expect(wrong).toEqual([]);
  });

  test('a browser-safe entry is exercised on the browser target by the consumer lane', () => {
    // The composed matrix, not one file's text: a scenario family lives in a module of its own.
    const matrix = z
      .array(z.object({ subpath: z.string(), target: z.string() }))
      .parse(OPTIONAL_PEER_MATRIX);
    const targets = new Map<string, string[]>();
    for (const row of matrix) {
      targets.set(row.subpath, [...(targets.get(row.subpath) ?? []), row.target]);
    }
    // At least one row, not every row: a subpath legitimately has several, and
    // an entry that works in a browser AND on a server should be exercised as
    // both. What must not happen is a browser promise with no browser row.
    const unexercised = MANIFEST.filter(
      (entry) => entry.browser && !(targets.get(entry.subpath) ?? []).includes('browser'),
    ).map((entry) => entry.subpath);
    expect(unexercised).toEqual([]);
  });

  test('every published export has a guide row that declares its maturity', () => {
    const guide = readFileSync(
      join(SRC, '../../../docs/guide/getting-started.md'),
      'utf8',
    );
    const rows = new Map(
      [...guide.matchAll(/^\| `(stitchkit(?:\/[\w-]+)*)` \|([^\n]*)$/gm)].map((row) => [
        row[1] ?? '',
        row[2] ?? '',
      ]),
    );
    expect(published.filter((entry) => !rows.has(entry))).toEqual([]);
    expect(
      published.filter((entry) => !/\b(stable|evolving)\b/.test(rows.get(entry) ?? '')),
    ).toEqual([]);
  });
});

const PROGRAM_OPTIONS: ts.CompilerOptions = {
  target: ts.ScriptTarget.ES2022,
  module: ts.ModuleKind.ESNext,
  moduleResolution: ts.ModuleResolutionKind.Bundler,
  skipLibCheck: true,
  noEmit: true,
};
const entryFiles = Object.values(ENTRYPOINTS).map((file) => join(SRC, file));
const program = ts.createProgram(entryFiles, PROGRAM_OPTIONS);
const checker = program.getTypeChecker();

/** Every name reachable from an entrypoint, including transitive `export *` declarations. */
function exportsOf(file: string): string[] {
  const source = program.getSourceFile(join(SRC, file));
  const moduleSymbol = source && checker.getSymbolAtLocation(source);
  if (!moduleSymbol) throw new Error(`cannot resolve public entrypoint ${file}`);
  return checker.getExportsOfModule(moduleSymbol).map((symbol) => symbol.getName());
}

function isTypeOnlyExport(symbol: ts.Symbol): boolean {
  const target =
    symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol;
  return (target.flags & ts.SymbolFlags.Value) === 0;
}

/** A type the checker keeps the arguments of, such as `Promise<T>` or an array. */
function isReference(type: ts.Type): type is ts.TypeReference {
  return 'target' in type;
}

function collectReturnedTypeExports(
  type: ts.Type | undefined,
  typeOnlyExports: ReadonlySet<string>,
  out: Set<string>,
  seen: Set<ts.Type>,
  depth: number,
): void {
  if (!type || seen.has(type)) return;
  seen.add(type);
  const aliasName = type.aliasSymbol?.getName();
  if (aliasName && typeOnlyExports.has(aliasName) && !aliasName.startsWith('Zod')) {
    out.add(aliasName);
  }
  const symName = type.getSymbol()?.getName();
  if (symName && typeOnlyExports.has(symName) && !symName.startsWith('Zod')) {
    out.add(symName);
  }
  if (type.isUnionOrIntersection()) {
    for (const part of type.types) {
      collectReturnedTypeExports(part, typeOnlyExports, out, seen, depth);
    }
    return;
  }
  if (isReference(type) && (checker.isArrayType(type) || checker.isTupleType(type))) {
    for (const arg of checker.getTypeArguments(type)) {
      collectReturnedTypeExports(arg, typeOnlyExports, out, seen, depth);
    }
    return;
  }
  if (
    isReference(type) &&
    (symName === 'Promise' ||
      symName === 'PromiseLike' ||
      symName === 'AsyncIterable' ||
      symName === 'AsyncGenerator')
  ) {
    for (const arg of checker.getTypeArguments(type)) {
      collectReturnedTypeExports(arg, typeOnlyExports, out, seen, depth);
    }
    return;
  }
  if (depth === 0) {
    const defineProp = type.getProperty('define');
    if (defineProp) {
      const defType = checker.getTypeOfSymbol(defineProp);
      for (const sig of defType.getCallSignatures()) {
        collectReturnedTypeExports(
          sig.getReturnType(),
          typeOnlyExports,
          out,
          seen,
          depth + 1,
        );
      }
    }
  }
}

/** Type-only exports of `file` paired with same-entrypoint functions whose return type produces them. */
function producersOf(file: string): Record<string, string[]> {
  const source = program.getSourceFile(join(SRC, file));
  const moduleSymbol = source && checker.getSymbolAtLocation(source);
  if (!moduleSymbol || !source)
    throw new Error(`cannot resolve public entrypoint ${file}`);
  const exported = checker.getExportsOfModule(moduleSymbol);
  const typeOnlyExports = new Set(
    exported.filter(isTypeOnlyExport).map((s) => s.getName()),
  );
  const byType: Record<string, string[]> = {};
  for (const sym of exported) {
    const fnName = sym.getName();
    if (typeOnlyExports.has(fnName) || /^[A-Z]/.test(fnName)) continue;
    const type = checker.getTypeOfSymbolAtLocation(sym, source);
    const sigs = type.getCallSignatures();
    if (sigs.length === 0) continue;
    const produced = new Set<string>();
    for (const sig of sigs) {
      collectReturnedTypeExports(
        sig.getReturnType(),
        typeOnlyExports,
        produced,
        new Set(),
        0,
      );
    }
    for (const typeName of produced) {
      if (typeName === fnName) continue;
      const list = byType[typeName] ?? [];
      list.push(fnName);
      byType[typeName] = list;
    }
  }
  return Object.fromEntries(
    Object.entries(byType)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([k, v]) => [k, [...new Set(v)].sort()]),
  );
}

/** Export table cells belong to the exact entrypoint section, including its subsections. */
function claimedExportNames(reference: string, entry: string): string[] {
  const heading = `## \`${entry}\``;
  const start = reference.indexOf(`${heading}\n`);
  if (start < 0) return [];
  const section = reference.slice(start + heading.length).split('\n## ')[0] ?? '';
  return [...section.matchAll(/^\| ((?:`[^`]+`[^|]*)+)\|/gm)].flatMap((row) =>
    [...(row[1] ?? '').matchAll(/`([A-Za-z_][A-Za-z0-9_]*)`/g)].map(
      (match) => match[1] ?? '',
    ),
  );
}

test('export claims distinguish real rows, ghost rows, prose and adjacent entrypoints', () => {
  const reference =
    '## `stitchkit/example`\n\nProse mentions `otherName`.\n\n| Export | Kind |\n|---|---|\n| `realName` / `GhostExport` | function |\n\n## `stitchkit/elsewhere`\n\n| `elsewhereName` | function |\n';
  expect(claimedExportNames(reference, 'stitchkit/example')).toEqual([
    'realName',
    'GhostExport',
  ]);
  const actual = new Set(['realName']);
  expect(
    claimedExportNames(reference, 'stitchkit/example').filter(
      (name) => !actual.has(name),
    ),
  ).toEqual(['GhostExport']);
  expect(
    claimedExportNames(
      reference.replace(' / `GhostExport`', ''),
      'stitchkit/example',
    ).filter((name) => !actual.has(name)),
  ).toEqual([]);
});

/** Every backticked identifier in the reference — the "documented" set. */
function documentedNames(): Set<string> {
  const txt = readFileSync(REFERENCE, 'utf8');
  const names = new Set<string>();
  for (const match of txt.matchAll(/`([A-Za-z_][A-Za-z0-9_]*)`/g)) {
    if (match[1]) names.add(match[1]);
  }
  return names;
}

describe('reference.md coverage', () => {
  const documented = documentedNames();
  const expectedSurface = z
    .record(z.string(), z.array(z.string()))
    .parse(JSON.parse(readFileSync(SURFACE_SNAPSHOT, 'utf8')));

  for (const [entry, file] of Object.entries(ENTRYPOINTS)) {
    test(`every export of ${entry} is documented`, () => {
      const missing = exportsOf(file).filter((name) => !documented.has(name));
      expect(missing).toEqual([]);
    });

    test(`every claimed export of ${entry} exists`, () => {
      const reference = readFileSync(REFERENCE, 'utf8');
      const claimed = claimedExportNames(reference, entry);
      expect(claimed.filter((name) => !exportsOf(file).includes(name))).toEqual([]);
    });

    test(`public surface of ${entry} matches its exact snapshot`, () => {
      const expected = expectedSurface[entry];
      if (!expected) throw new Error(`missing public-surface snapshot for ${entry}`);
      expect(exportsOf(file).sort()).toEqual(expected);
    });
  }

  test('public-surface-producers.json matches the real TypeScript return-type producer map', () => {
    const expectedProducers = z
      .record(z.string(), z.record(z.string(), z.array(z.string())))
      .parse(JSON.parse(readFileSync(PRODUCERS_SNAPSHOT, 'utf8')));
    const actual: Record<string, Record<string, string[]>> = {};
    for (const [entry, file] of Object.entries(ENTRYPOINTS)) {
      const map = producersOf(file);
      if (Object.keys(map).length > 0) actual[entry] = map;
    }
    expect(actual).toEqual(expectedProducers);
  });
});

/**
 * Exports of `program`'s module `file` whose declaration carries no JSDoc text. An export is
 * followed to the module that declares it, because an entrypoint only re-exports; a name that
 * is both a type and a value counts as documented when either declaration is.
 */
function undocumentedExports(
  checked: ts.Program,
  file: string,
  only?: readonly string[],
): string[] {
  const typeChecker = checked.getTypeChecker();
  const source = checked.getSourceFile(file);
  const moduleSymbol = source && typeChecker.getSymbolAtLocation(source);
  if (!moduleSymbol) throw new Error(`cannot resolve ${file}`);
  const exported = typeChecker.getExportsOfModule(moduleSymbol);
  const absent = (only ?? []).filter(
    (name) => !exported.some((s) => s.getName() === name),
  );
  if (absent.length > 0)
    throw new Error(`${file} no longer exports ${absent.join(', ')}`);
  return exported
    .filter((symbol) => only === undefined || only.includes(symbol.getName()))
    .filter((symbol) => {
      const declared =
        symbol.flags & ts.SymbolFlags.Alias
          ? typeChecker.getAliasedSymbol(symbol)
          : symbol;
      return (
        ts.displayPartsToString(declared.getDocumentationComment(typeChecker)).trim() ===
        ''
      );
    })
    .map((symbol) => symbol.getName());
}

// Entrypoints whose whole surface is new enough that every export explains itself.
const FULLY_DOCUMENTED = [
  'stitchkit/cli/publish',
  'stitchkit/process',
  'stitchkit/process/bootstrap',
  'stitchkit/files/packaging',
  'stitchkit/files/atomic',
  'stitchkit/application/admission',
  'stitchkit/tools/mcp',
  'stitchkit/handler',
  'stitchkit/agent-runtime/react',
  'stitchkit/agent-runtime/realtime',
  'stitchkit/agent-runtime/postgres',
  'stitchkit/agent-runtime/openai',
  'stitchkit/agent-runtime/anthropic',
  'stitchkit/agent-runtime/ai-sdk',
  'stitchkit/agent-executor',
  'stitchkit/agent-executor/acp',
  'stitchkit/agent-executor/claude',
  'stitchkit/agent-executor/claude-sdk',
  'stitchkit/agent-executor/codex',
  'stitchkit/agent-executor/testing',
  'stitchkit/agent-executor/testing/claude-sdk',
  'stitchkit/spend',
  'stitchkit/spend/testing',
  'stitchkit/service-host',
  'stitchkit/service-host/macos',
  'stitchkit/service-host/work',
  'stitchkit/products',
  'stitchkit/products/install',
  'stitchkit/local-service',
  'stitchkit/local-service/contract',
  'stitchkit/program',
  'stitchkit/program/folders',
  'stitchkit/fields',
  'stitchkit/program-host',
  'stitchkit/primitives/errors',
  'stitchkit/streams',
  'stitchkit/sync',
  'stitchkit/sync/postgres',
  'stitchkit/postgres',
  'stitchkit/env',
  'stitchkit/device-relay',
  'stitchkit/unix-client',
  'stitchkit/apple',
  'stitchkit/voice/deepgram',
  'stitchkit/voice/elevenlabs',
];

// Names added to older entrypoints since 0.102.0; the rest of those entrypoints predates this rule.
const DOCUMENTED_ADDITIONS: Record<string, readonly string[]> = {
  'stitchkit/contract': [
    'DEFAULT_TIME_ZONE',
    'ErrorCodeMapping',
    'IanaTimeZone',
    'IanaTimeZoneSchema',
    'OperationEffect',
    'OperationEffectSchema',
    'OperationReadClassification',
    'ScopedDefineEndpoints',
    'canonicalizeIanaTimeZone',
    'composeEndpoints',
    'contractOperationEffects',
    'defineEndpoints',
    'isReadOnlyOperation',
    'requireContractOperationEffects',
  ],
  'stitchkit/http': [
    'BRIDGE_ORIGIN',
    'BridgeAbortFrame',
    'BridgeAbortFrameSchema',
    'BridgeClientPort',
    'BridgeDropReason',
    'BridgeFailureCode',
    'BridgeFailureCodeSchema',
    'BridgeFailureError',
    'BridgeFailureFrame',
    'BridgeFailureFrameSchema',
    'BridgeFetch',
    'BridgeFetchOptions',
    'BridgeFrame',
    'BridgeFrameSchema',
    'BridgeHeaderEntry',
    'BridgeHeaderEntrySchema',
    'BridgeHelloFrame',
    'BridgeHelloFrameSchema',
    'BridgeInvoke',
    'BridgeRequestFrame',
    'BridgeRequestFrameSchema',
    'BridgeResponseFrame',
    'BridgeResponseFrameSchema',
    'DEFAULT_BRIDGE_MAX_FRAME_BYTES',
    'DEFAULT_PROXY_REQUEST_HEADERS',
    'DEFAULT_PROXY_RESPONSE_HEADERS',
    'ApiProxyConfig',
    'ForwardToApiOptions',
    'ProxyFetch',
    'createApiProxy',
    'createBridgeFetch',
    'forwardToApi',
  ],
  'stitchkit/tools': [
    'AgentInputAnswer',
    'AgentInputOption',
    'AgentInputQuestion',
    'AgentTool',
    'AgentToolCall',
    'AgentToolInputPrompt',
    'AgentToolInputPromptSchema',
    'DefineAgentToolConfig',
    'ToolAccess',
    'ToolGate',
    'ToolOpenReason',
    'ToolSurfaceProjection',
    'defineAgentTool',
    'mountAgentTools',
  ],
  'stitchkit/tools/connections': [
    'ConnectionFailureContext',
    'ConnectionOperation',
    'ConnectionOperationLimits',
    'ConnectionPhase',
    'ConnectionResponseTooLargeError',
    'ConnectionTimeoutError',
    'McpConnectionLimits',
  ],
  'stitchkit/cli': [
    'CliProfileDefaultPolicy',
    'CliTrustRootSchema',
    'CliUpdateDeltaConfig',
    'LocalKeyInitCommandConfig',
    'LocalKeyInitOutput',
    'LocalKeyInitOutputSchema',
    'ReadSecretFileOptions',
    'ReadSecretOptions',
    'RuntimeToolDefinitionWithoutOutput',
    'SecretInputStream',
    'defineLocalKeyInitCommand',
    'readSecret',
    'readSecretFile',
  ],
  'stitchkit/primitives': [
    'CanonicalJsonOptions',
    'ProcessInstance',
    'ProcessInstanceSchema',
    'canonicalJson',
  ],
  'stitchkit/server': [
    'CapabilityWriteMethod',
    'CapabilityWriteRule',
    'DEFAULT_LOCAL_HOST_CLIENT_ID_HEADER',
    'DevicePresenceAccountResolver',
    'DevicePresenceServer',
    'DevicePresenceServerOptions',
    'DevicePresenceServerSnapshot',
    'ErrorCodeMapping',
    'HostClient',
    'LocalConsentAuthorization',
    'LocalConsentDecision',
    'LocalConsentKeyConfig',
    'LocalConsentKeyIssuance',
    'LocalConsentKeyRequest',
    'LocalConsentKeyRequestSchema',
    'LocalConsentQuestion',
    'LocalControlGuard',
    'LocalControlGuardConfig',
    'LocalControlJournal',
    'LocalControlJournalConfig',
    'LocalControlJournalEntry',
    'LocalControlJournalEntrySchema',
    'LocalHostClientData',
    'LocalHostClients',
    'LocalHostClientsConfig',
    'LocalHostClientsSetup',
    'LocalHostGuard',
    'LocalHostGuardConfig',
    'NormalizeErrorOptions',
    'ReportedClient',
    'ReportedClientField',
    'ReportedClientOptions',
    'SafeFetch',
    'SafeFetchError',
    'SafeFetchErrorReason',
    'SafeFetchLookup',
    'SafeFetchOptions',
    'UnixClientRequestOptions',
    'bindDevicePresence',
    'createLocalConsentKeyIssuance',
    'createLocalControlGuard',
    'createLocalControlJournal',
    'createLocalHostClients',
    'createLocalHostGuard',
    'createSafeFetch',
    'extractReportedClient',
    'secretsEqual',
  ],
  'stitchkit/node': [
    'LocalConsentAuthorization',
    'LocalConsentDecision',
    'LocalConsentKeyConfig',
    'LocalConsentKeyIssuance',
    'LocalConsentKeyRequest',
    'LocalConsentKeyRequestSchema',
    'LocalConsentQuestion',
    'LocalControlGuard',
    'LocalControlGuardConfig',
    'LocalControlJournal',
    'LocalControlJournalConfig',
    'LocalControlJournalEntry',
    'LocalControlJournalEntrySchema',
    'ReportedClient',
    'ReportedClientField',
    'ReportedClientOptions',
    'SafeFetch',
    'SafeFetchError',
    'SafeFetchErrorReason',
    'SafeFetchLookup',
    'SafeFetchOptions',
    'UnixClientRequestOptions',
    'createLocalConsentKeyIssuance',
    'createLocalControlGuard',
    'createLocalControlJournal',
    'createSafeFetch',
    'extractReportedClient',
    'secretsEqual',
  ],
  'stitchkit/live': [
    'WatchAccepted',
    'WatchFanout',
    'WatchFanoutConfig',
    'WatchFanoutDelivery',
    'WatchFanoutUpstream',
    'WatchOpenInput',
    'createWatchFanout',
  ],
  'stitchkit/testing': [
    'TOOL_SURFACE_CHECK_NAMES',
    'ToolSurfaceAgentParityTarget',
    'ToolSurfaceCheckConfig',
    'ToolSurfaceCheckName',
    'ToolSurfaceCheckNameSchema',
    'ToolSurfaceCheckOutcome',
    'ToolSurfaceCheckReport',
    'ToolSurfaceCliCallableConfig',
    'ToolSurfaceCliConfig',
    'ToolSurfaceCliParityTarget',
    'ToolSurfaceDeadReferencesConfig',
    'ToolSurfaceError',
    'ToolSurfaceFinding',
    'ToolSurfaceFindingSchema',
    'ToolSurfaceGetReadsConfig',
    'ToolSurfaceGetReadsRegistry',
    'ToolSurfaceGetReadsRegistrySchema',
    'ToolSurfaceHttpParityTarget',
    'ToolSurfaceMcpParityTarget',
    'ToolSurfaceMcpSurface',
    'ToolSurfaceOperationEffectsConfig',
    'ToolSurfaceParityCase',
    'ToolSurfaceParityConfig',
    'ToolSurfaceParityTransport',
    'ToolSurfaceProjectionOptions',
    'ToolSurfaceRatchetBaseline',
    'ToolSurfaceRatchetBaselineSchema',
    'ToolSurfaceRatchetConfig',
    'ToolSurfaceRatchetSnapshot',
    'assertToolSurface',
    'checkToolSurface',
    'computeToolSurfaceRatchet',
    'formatToolSurfaceReport',
    'writeToolSurfaceBaseline',
  ],
  'stitchkit/tools/toolkit': ['ToolkitConfig'],
  'stitchkit/realtime': [
    'DEFAULT_DEVICE_PRESENCE_COMMAND_TIMEOUT_MS',
    'DEFAULT_DEVICE_PRESENCE_PREFIX',
    'DEFAULT_DEVICE_PRESENCE_REQUEST_TIMEOUT_MS',
    'DevicePresenceAnnounceAck',
    'DevicePresenceAnnouncePayload',
    'DevicePresenceCapabilityDef',
    'DevicePresenceCapabilityKey',
    'DevicePresenceCapabilityMap',
    'DevicePresenceCapabilityResult',
    'DevicePresenceClient',
    'DevicePresenceClientConfig',
    'DevicePresenceCommandContext',
    'DevicePresenceCommandDelivery',
    'DevicePresenceCommandHandler',
    'DevicePresenceCommandRequest',
    'DevicePresenceCommandResult',
    'DevicePresenceContract',
    'DevicePresenceContractOptions',
    'DevicePresenceDevice',
    'DevicePresenceErrorCode',
    'DevicePresenceErrorCodeSchema',
    'DevicePresenceEventNames',
    'DevicePresenceIdentity',
    'DevicePresenceIdentitySchema',
    'DevicePresenceRelayAdapter',
    'DevicePresenceRelayAdapterConfig',
    'DevicePresenceRelayState',
    'DevicePresenceRelayStateSchema',
    'DevicePresenceRelayStateSource',
    'DevicePresenceSchemas',
    'DevicePresenceSendCommandInput',
    'DevicePresenceSnapshot',
    'DevicePresenceStateUpdateAck',
    'DevicePresenceStateUpdatePayload',
    'DevicePresenceStates',
    'DevicePresenceStatesInput',
    'DevicePresenceSubscriber',
    'createDevicePresenceClient',
    'createDevicePresenceContract',
    'createDevicePresenceRelayAdapter',
  ],
  'stitchkit/agent-runtime/testing': [
    'inspectAgentRun',
    'AgentStoreConformanceCapabilities',
    'ScriptedModelStep',
    'createScriptedModelDriver',
  ],
  'stitchkit/agent-runtime': [
    'AgentBranchRefusal',
    'AgentBranchRefusalCode',
    'AgentChildManagerConfig',
    'AgentChildToolsConfig',
    'AgentCompactionSummaryOutput',
    'AgentCompleteStopPolicy',
    'AgentConversationBranchPlan',
    'AgentEventSearchToolsConfig',
    'AgentInvalidToolInputError',
    'AgentModelDriver',
    'AgentModelDriverDecorator',
    'AgentModelDriverFactory',
    'AgentModelFunctionToolSpec',
    'AgentModelJsonValue',
    'AgentModelProviderToolSpec',
    'AgentProviderError',
    'AgentProviderStreamCutErrorOptions',
    'AgentRetryAttemptRecord',
    'AgentRetryExhaustedError',
    'AgentRetryExhaustedErrorDetails',
    'AgentRuntimeStoreCapabilities',
    'AgentScheduleToolsConfig',
    'AgentStateToolsConfig',
    'AgentStepChunkIntervals',
    'AgentStoreOptionalCapability',
    'AgentStoreUnsupportedCapabilityError',
    'AgentStructuredOutputError',
    'AgentToolApprovalErrorReason',
    'AgentToolInputError',
    'AgentToolInputErrorReason',
    'AgentToolInputRequestPartSchema',
    'AgentToolInputResponsePartSchema',
    'AgentUnknownToolError',
    'CompletePromptInput',
    'CompleteStreamPart',
    'CompleteTextOptions',
    'CompleteTextStream',
    'PostgresAgentEventSearchConfig',
    'carriedToolWork',
    'completeObject',
    'completeText',
    'composeModelDrivers',
    'isAgentProviderError',
    'modelInvocationSpendAttribution',
    'streamComplete',
    'wrapModelDriver',
    'AgentStepBarrierError',
    'AgentStepBarriers',
    'AgentToolCallDependencies',
    'createToolDependencyResolver',
  ],
  'stitchkit/agent-runtime/sandbox': [
    'AgentSandboxGrade',
    'AgentSandboxGradeSchema',
    'AgentSandboxRestriction',
    'AgentSandboxRestrictionSchema',
    'missingSandboxRestrictions',
  ],
  'stitchkit/agent-runtime/openrouter': [
    'OPENROUTER_API_BASE_URL',
    'OpenRouterAdmissionPolicy',
    'OpenRouterAdmissionReason',
    'OpenRouterAudioSource',
    'OpenRouterAudioSpeechInput',
    'OpenRouterAudioSpeechResult',
    'OpenRouterAudioTranscriptionInput',
    'OpenRouterAudioTranscriptionResponse',
    'OpenRouterAudioTranscriptionResponseSchema',
    'OpenRouterAudioTranscriptionResult',
    'OpenRouterCatalogCache',
    'OpenRouterCatalogCacheOptions',
    'OpenRouterCatalogCacheReadResult',
    'OpenRouterCatalogSnapshot',
    'OpenRouterCatalogStore',
    'OpenRouterEmbeddingsInput',
    'OpenRouterEmbeddingsResponse',
    'OpenRouterEmbeddingsResult',
    'OpenRouterEndpoint',
    'OpenRouterEndpointSummary',
    'OpenRouterEndpointSummarySchema',
    'OpenRouterFetch',
    'OpenRouterHttpMethod',
    'OpenRouterImageGenerationInput',
    'OpenRouterImageGenerationResponse',
    'OpenRouterImageGenerationResponseSchema',
    'OpenRouterImageGenerationResult',
    'OpenRouterJsonResponse',
    'OpenRouterMaxPrice',
    'OpenRouterModelAdmission',
    'OpenRouterModelAliasTarget',
    'OpenRouterModelAliasTargetSchema',
    'OpenRouterModelFilter',
    'OpenRouterModelPricingCeiling',
    'OpenRouterModelPricingCeilingSchema',
    'OpenRouterModelReasoningMeta',
    'OpenRouterModelReasoningMetaSchema',
    'OpenRouterPricingTier',
    'OpenRouterPricingTierSchema',
    'OpenRouterProviderRouting',
    'OpenRouterQueryParams',
    'OpenRouterReasoningEffort',
    'OpenRouterRequestJsonOptions',
    'OpenRouterRequestPolicy',
    'OpenRouterRequestStreamOptions',
    'OpenRouterRerankInput',
    'OpenRouterRerankResponse',
    'OpenRouterRerankResult',
    'OpenRouterRoutePin',
    'OpenRouterRouteResolver',
    'OpenRouterRouteStore',
    'OpenRouterSnapshotModel',
    'OpenRouterSnapshotOptions',
    'OpenRouterSpeechFormat',
    'OpenRouterStreamResponse',
    'OpenRouterSystemOneInput',
    'OpenRouterSystemOneQuestion',
    'OpenRouterSystemOneResponse',
    'OpenRouterSystemOneResponseSchema',
    'OpenRouterSystemOneResult',
    'OpenRouterTransportOptions',
    'OpenRouterVideoJobInput',
    'OpenRouterVideoStatusResponse',
    'OpenRouterVideoStatusResult',
    'OpenRouterVideoSubmitInput',
    'OpenRouterVideoSubmitResponse',
    'OpenRouterVideoSubmitResult',
    'createOpenRouterCatalogCache',
    'findOpenRouterModel',
    'listOpenRouterModels',
    'openRouterAudioSpeech',
    'openRouterAudioTranscription',
    'openRouterDownloadVideo',
    'openRouterEmbeddings',
    'openRouterGenerateImages',
    'openRouterGetVideo',
    'openRouterRequestJson',
    'openRouterRequestStream',
    'openRouterRerank',
    'openRouterSubmitVideo',
    'openRouterSystemOne',
    'resolveOpenRouterModelCeiling',
    'summarizeOpenRouterEndpoints',
  ],
  'stitchkit/agent-runtime/browser': [
    'AgentApprovalResponseInput',
    'AgentBrowserCommand',
    'AgentBrowserRequest',
    'AgentBrowserRequestSchema',
    'AgentControlDeliveryOutcome',
    'AgentControlDeliveryOutcomeSchema',
    'AgentControlErrorCode',
    'AgentControlErrorCodeSchema',
    'AgentController',
    'AgentControllerConfig',
    'AgentControllerState',
    'AgentConversationActivity',
    'AgentConversationActivitySchema',
    'AgentConversationState',
    'AgentConversationStateSchema',
    'AgentHostAvailability',
    'AgentHostAvailabilitySchema',
    'AgentHostStatus',
    'AgentHostStatusSchema',
    'AgentInputAnswer',
    'AgentInputAnswerSchema',
    'AgentInputOption',
    'AgentInputOptionSchema',
    'AgentInputQuestion',
    'AgentInputQuestionSchema',
    'AgentInputResponseInput',
    'AgentPendingApproval',
    'AgentPendingApprovalSchema',
    'AgentToolInputRequestPartSchema',
    'AgentToolInputResponsePartSchema',
    'deriveAgentPendingInputs',
    'AgentPendingDelivery',
    'AgentPendingDeliverySchema',
    'AgentPendingInput',
    'AgentPendingInputSchema',
    'AgentPermissionMode',
    'AgentPermissionModeSchema',
    'AgentWriteOperation',
    'AgentWriteOperationSchema',
    'agentControlRealtimeContract',
    'createAgentController',
    'deriveAgentConversationActivity',
    'deriveAgentConversationState',
    'reduceAgentControlDelivery',
  ],
  'stitchkit/application': [
    'AppliedSqliteMigration',
    'DiagnosticJournalAnomaly',
    'DiagnosticJournalAnomalySchema',
    'DiagnosticJournalReadResult',
    'DiagnosticJournalRecoveryError',
    'DiagnosticJournalRecoveryErrorOptions',
    'DiagnosticJournalRecoveryStatus',
    'DiagnosticJournalRecoveryStatusSchema',
    'DiagnosticJournalStartupRefusalPolicy',
    'DiagnosticJournalStartupRefusalPolicySchema',
    'DiagnosticJournalStartupRefusalReason',
    'DiagnosticJournalStartupRefusalReasonSchema',
    'DiagnosticJournalStartupScan',
    'DiagnosticJournalStartupScanSchema',
    'DirectoryInboxAccept',
    'DirectoryInboxAcceptResult',
    'DirectoryInboxAcceptResultSchema',
    'DirectoryInboxIdentity',
    'DirectoryInboxIdentitySchema',
    'SqliteMigration',
    'SqliteMigrationDefinition',
    'SqliteMigrationRun',
    'StateStoreUpdateContext',
    'createDiagnosticJournalReadResultSchema',
    'planSqliteMigrations',
  ],
  'stitchkit/application/diagnostic-journal': [
    'DiagnosticJournalReaderConfig',
    'readDiagnosticJournal',
  ],
  'stitchkit/files': [
    'AtomicFilePublicationError',
    'FileObservation',
    'MAX_POLLED_JSON_PATHS',
    'PolledJsonChange',
    'PolledJsonOptions',
    'RegularFileAccept',
    'RegularFileAsyncReadOptions',
    'RegularFileReadOptions',
    'RegularFileRefusal',
    'WaitForDirectoryOptions',
    'WriteFileAtomicOwner',
    'waitForDirectory',
  ],
  'stitchkit/telegram': [
    'StoredTelegramUpdateExhaustion',
    'TelegramBotApiFile',
    'TelegramBroadcastFailure',
    'TelegramBroadcastFailureSchema',
    'TelegramUpdateAttemptContext',
    'TelegramUpdateAttemptIdentity',
    'TelegramUpdateAttemptIntakeConfig',
    'TelegramUpdateIntakeOptions',
    'TelegramUpdateDurableStore',
    'TelegramUpdateExhaustion',
    'TelegramUpdateExhaustionFailure',
    'TelegramUpdateExhaustionQuery',
    'TelegramUpdateFencedStore',
    'TelegramUpdateOwnershipLostError',
    'TELEGRAM_WIDGET_LIMITS',
    'TelegramSharedWidgetQuery',
    'TelegramSharedWidgetQuerySchema',
    'TelegramWidgetDataSchema',
    'TelegramWidgetHtmlSchema',
    'TelegramWidgetMessage',
    'TelegramWidgetMessageSchema',
    'TelegramWidgetQuery',
    'TelegramWidgetQueryParse',
    'TelegramWidgetQuerySchema',
    'parseTelegramSharedWidgetQuery',
    'parseTelegramWidgetQuery',
  ],
  'stitchkit/telegram/grammy': [
    'TelegramAnswerWidgetQueryParams',
    'TelegramEditMessageWidgetDataParams',
    'TelegramEditSharedWidgetDataParams',
    'TelegramSendSharedWidgetParams',
    'TelegramSendWidgetParams',
    'TelegramWidgetApi',
    'TelegramWidgetCallOptions',
    'telegramWidgetApi',
  ],
  'stitchkit/telegram/html': [
    'TelegramMarkdownSplitError',
    'TelegramMarkdownSplitOptions',
    'TelegramMarkdownSplitRefusal',
    'markdownToTelegramHtml',
    'splitTelegramMarkdown',
  ],
  'stitchkit/agent-runtime/harness': [
    'AgentHarnessInputAuthorization',
    'AgentHarnessInputAuthorizationResult',
    'AgentHarnessInputDecision',
    'AgentHarnessInputRejectedError',
    'AgentHarnessInputRequest',
    'AgentHarnessPendingInput',
  ],
  'stitchkit/agent-runtime/sqlite/bun': ['SqliteSearchIndexOptimizeOptions'],
  'stitchkit/agent-runtime/sqlite/node': ['SqliteSearchIndexOptimizeOptions'],
};

describe('public exports explain themselves in one line', () => {
  test('the detector reports an undocumented export and accepts a documented one', () => {
    const virtual = new Map([
      [
        '/virtual/owner.ts',
        [
          '/** Documented value. */',
          'export const documentedValue = 1;',
          'export const undocumentedValue = 2;',
          '/** Documented by its type alone. */',
          'export type Both = number;',
          'export const Both = 3;',
        ].join('\n'),
      ],
      [
        '/virtual/entry.ts',
        "export * from './owner';\nexport { documentedValue as renamed } from './owner';",
      ],
    ]);
    const host = ts.createCompilerHost(PROGRAM_OPTIONS);
    const realSource = host.getSourceFile.bind(host);
    host.getSourceFile = (name, languageVersion, ...rest) => {
      const text = virtual.get(name);
      return text === undefined
        ? realSource(name, languageVersion, ...rest)
        : ts.createSourceFile(name, text, languageVersion, true);
    };
    host.fileExists = (name) => virtual.has(name) || ts.sys.fileExists(name);
    host.directoryExists = (name) =>
      name.startsWith('/virtual') || ts.sys.directoryExists(name);
    host.readFile = (name) => virtual.get(name) ?? ts.sys.readFile(name);
    const virtualProgram = ts.createProgram(['/virtual/entry.ts'], PROGRAM_OPTIONS, host);
    expect(undocumentedExports(virtualProgram, '/virtual/entry.ts')).toEqual([
      'undocumentedValue',
    ]);
  });

  for (const entry of FULLY_DOCUMENTED) {
    test(`every export of ${entry} has a JSDoc line`, () => {
      const file = ENTRYPOINTS[entry];
      if (!file) throw new Error(`${entry} is not a published entrypoint`);
      expect(undocumentedExports(program, join(SRC, file))).toEqual([]);
    });
  }

  for (const [entry, names] of Object.entries(DOCUMENTED_ADDITIONS)) {
    test(`the names added to ${entry} have a JSDoc line`, () => {
      const file = ENTRYPOINTS[entry];
      if (!file) throw new Error(`${entry} is not a published entrypoint`);
      expect(undocumentedExports(program, join(SRC, file), names)).toEqual([]);
    });
  }
});
