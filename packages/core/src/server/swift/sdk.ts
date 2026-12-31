import type { z } from 'zod';
import type { ContractDef } from '../../contract/define';
import type { StitchErrorCode } from '../../contract/errors';
import { isRecord } from '../../internal/typed';
import { defineSnapshot, type SnapshotDefinition } from '../../realtime/snapshot';
import { declaration } from './declarations';
import { capital, quoted, swiftName, swiftNames, swiftString } from './names';
import {
  followName,
  operationSource,
  type PlannedOperation,
  planOperation,
  servesLiveFeed,
} from './operations';
import { runtimeClient } from './runtime-client';
import { runtimeErrors } from './runtime-errors';
import { runtimeFeed } from './runtime-feed';
import { runtimeOwnerCheck } from './runtime-owner';
import { runtimeService } from './runtime-service';
import { runtimeSnapshots } from './runtime-snapshot';
import { runtimeStream } from './runtime-stream';
import { runtimeStub, runtimeStubStreams } from './runtime-stub';
import { runtimeTransport } from './runtime-transport';
import { runtimeUnixSocket } from './runtime-unix';
import { runtimeValues } from './runtime-values';
import { type SwiftShape, swiftShape } from './schema';
import { swiftFile } from './source';
import { type NamedSource, splitSources } from './split';
import { SwiftTypes, type TypeRoot } from './types';

/** One contract of the client and what is taken from it. */
export interface SwiftSDKService {
  readonly contract: ContractDef;
  /** Exact endpoint keys; without it, every operation the contract serves over HTTP. */
  readonly operations?: readonly string[];
  /** A subset of top-level response fields, keyed by operation. */
  readonly projections?: Readonly<Record<string, readonly string[]>>;
}

/** Source by file name. */
export type SwiftSDKFiles = Readonly<Record<string, string>>;

export interface SwiftSDKOptions {
  /** Contracts by the property they get on the client: `control` → `client.control`. */
  readonly services?: Readonly<Record<string, SwiftSDKService>>;
  /** Named, one-way snapshot routes. */
  readonly events?: Readonly<Record<string, SnapshotDefinition>>;
  /** Swift names for schemas, wherever they are used. */
  readonly types?: Readonly<Record<string, z.ZodType>>;
  /**
   * The module the contract's schemas are exported from. A type inside others
   * takes the name of its export; anything that is not a schema is passed over.
   */
  readonly schemas?: Readonly<Record<string, unknown>>;
  /** The enum every contract type is nested in. Default `API`. */
  readonly namespace?: string;
  /**
   * `internal` (default) for files compiled into the application: the compiler
   * then drops what it does not use. `public` for a library of its own.
   */
  readonly access?: 'internal' | 'public';
  /**
   * `false` leaves `Hashable` out of the contract's structs and unions, which
   * takes a quarter off a release build. Enums keep it. Default `true`.
   */
  readonly hashable?: boolean;
  /** Add `StitchUnixSocketTransport`, HTTP over a Unix socket. */
  readonly unixSocket?: boolean;
  /**
   * Add `StitchServiceTransport`, which carries calls of named services over a connection the
   * application brings. The key is a property of `services`, the value the name the connection
   * knows it by: `{ control: 'app.control' }`.
   */
  readonly serviceCalls?: Readonly<Record<string, string>>;
  /** Add `StitchOwnerCheck`, which asks the person for Touch ID, Face ID or the password. */
  readonly ownerCheck?: boolean;
  /** Fail when the checked-in files are not what would be generated. */
  readonly check?: SwiftSDKFiles;
}

/** Codes the framework itself answers with over HTTP, declared by no contract. */
const FRAMEWORK_CODES = [
  'APPLICATION_NOT_ACCEPTING',
  'BAD_REQUEST',
  'CONFLICT',
  'FORBIDDEN',
  'INTERNAL_SERVER_ERROR',
  'METHOD_NOT_ALLOWED',
  'NOT_FOUND',
  'NOT_IMPLEMENTED',
  'RATE_LIMITED',
  'REQUEST_TIMEOUT',
  'STREAM_FRAME_TOO_LARGE',
  'STREAM_ITEM_INVALID',
  'STREAM_LIFETIME_EXCEEDED',
  'STREAM_TERMINAL_MISSING',
  'UNAUTHORIZED',
  'VALIDATION_ERROR',
] as const satisfies readonly StitchErrorCode[];

interface PlannedService {
  readonly property: string;
  readonly type: string;
  readonly operations: readonly PlannedOperation[];
}

function planService(name: string, service: SwiftSDKService): PlannedService {
  const { contract, projections = {} } = service;
  const { endpoints } = contract;
  const selected =
    service.operations ??
    Object.keys(endpoints).filter((key) => {
      const expose = endpoints[key]?.expose;
      return !expose || expose.some((transport) => transport === 'HTTP');
    });
  for (const key of selected)
    if (!Object.hasOwn(endpoints, key))
      throw new TypeError(`${name}.${key}: unknown operation`);
  if (new Set(selected).size !== selected.length)
    throw new TypeError(`${name}: an operation is selected twice`);
  for (const key of Object.keys(projections))
    if (!selected.includes(key))
      throw new TypeError(`${name}.${key}: projection for unselected operation`);
  // Contract order, so the order of a selection changes nothing.
  const keys = Object.keys(endpoints).filter((key) => selected.includes(key));
  const methods = swiftNames(keys);
  return {
    property: swiftName(name),
    type: `${capital(swiftName(name))}Service`,
    operations: keys.flatMap((key) => {
      const endpoint = endpoints[key];
      if (!endpoint) return [];
      const method = methods.get(key) ?? key;
      const { prefix } = contract.meta;
      return [planOperation(name, prefix, key, method, endpoint, projections[key])];
    }),
  };
}

interface PlannedSnapshot extends TypeRoot {
  readonly event: string;
  readonly definition: SnapshotDefinition;
}

function planSnapshots(
  events: NonNullable<SwiftSDKOptions['events']>,
): PlannedSnapshot[] {
  return Object.entries(events)
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([name, given]) => {
      const location = `events.${name}`;
      const definition = defineSnapshot(given.path, given.schema, given.maxBytes);
      const event = swiftName(name);
      return {
        event,
        definition,
        location,
        name: `${capital(event)}Snapshot`,
        group: 'Snapshots',
        io: 'output',
        shape: swiftShape(definition.schema, 'output', location),
      };
    });
}

/** Both sides of a schema that can be described; a transform has only its input. */
function describedSides(schema: z.ZodType, location: string) {
  const sides: { io: 'input' | 'output'; shape: SwiftShape }[] = [];
  let refusal: unknown;
  for (const io of ['output', 'input'] as const) {
    try {
      sides.push({ io, shape: swiftShape(schema, io, location) });
    } catch (error) {
      refusal ??= error;
    }
  }
  return { sides, refusal };
}

function isSchema(value: unknown): value is z.ZodType {
  return isRecord(value) && '_zod' in value && 'safeParse' in value;
}

function serviceSource(types: SwiftTypes, namespace: string, service: PlannedService) {
  return `extension ${namespace} {
public struct ${service.type}: Sendable {
    let client: StitchClient

${service.operations.map((operation) => operationSource(types, operation)).join('\n\n')}
}
}`;
}

function snapshotSource(types: SwiftTypes, namespace: string, snapshot: PlannedSnapshot) {
  const { event, definition } = snapshot;
  // The method stands outside the namespace, so its type is spelled from there.
  const type = types.spell(snapshot.shape, snapshot.name, `${namespace}.`);
  return `    public func ${event}Request() async throws -> URLRequest {
        try await request(${swiftString(definition.path)})
    }

    public func watch${capital(event)}(next: @Sendable (${type}) async throws -> Void) async throws {
        try await watch(
            ${swiftString(event)}, try await ${event}Request(), maxBytes: ${definition.maxBytes}, next: next)
    }`;
}

/** The names a connection knows the services by, once every operation is one it can carry. */
function planServiceCalls(options: SwiftSDKOptions, services: readonly PlannedService[]) {
  if (!options.serviceCalls) return undefined;
  const names = Object.entries(options.serviceCalls).map(([given, name]) => {
    const property = swiftName(given);
    const service = services.find((candidate) => candidate.property === property);
    if (!service)
      throw new TypeError(`serviceCalls.${given}: services has no such property`);
    if (!name) throw new TypeError(`serviceCalls.${given}: expected a name`);
    for (const { endpoint, location } of service.operations)
      if (endpoint.method !== 'POST' || endpoint.params)
        throw new TypeError(
          `${location}: a service call has only a body, so it carries a POST without path parameters`,
        );
    return `        ${swiftString(property)}: ${swiftString(name)}`;
  });
  if (!names.length) throw new TypeError('serviceCalls: expected at least one service');
  return `extension StitchServiceTransport {
    /// The name of each service on the connection, by the property of the client.
    static let services: [String: String] = [
${names.sort().join(',\n')},
    ]
}`;
}

function codesSource(services: readonly PlannedService[]) {
  const codes = new Set<string>(FRAMEWORK_CODES);
  for (const { operations } of services)
    for (const { endpoint } of operations)
      for (const { code } of endpoint.refuses ?? []) codes.add(code);
  const sorted = [...codes].sort();
  const names = swiftNames(sorted);
  return `/// The reasons the contract and the framework name.
extension StitchServerError.Code {
${sorted.map((code) => `    public static let ${quoted(names.get(code) ?? code)}: Self = ${swiftString(code)}`).join('\n')}
}`;
}

function assertCurrent(expected: SwiftSDKFiles, given: SwiftSDKFiles) {
  const problems = [
    ...Object.keys(expected).flatMap((name) =>
      given[name] === undefined
        ? [`${name} is missing`]
        : given[name] === expected[name]
          ? []
          : [`${name} differs`],
    ),
    ...Object.keys(given)
      .filter((name) => expected[name] === undefined)
      .map((name) => `${name} is no longer generated`),
  ];
  if (problems.length)
    throw new Error(`Generated Swift SDK is stale: ${problems.sort().join(', ')}`);
}

/** Generate one dependency-free Foundation client, as files of one Swift module. */
export function generateSwiftSDK(options: SwiftSDKOptions): SwiftSDKFiles {
  const { namespace = 'API', access = 'internal', hashable = true } = options;
  if (!/^[A-Z][A-Za-z0-9]*$/.test(namespace) || namespace.startsWith('Stitch'))
    throw new TypeError(`namespace: ${namespace} is not usable as a Swift type name`);
  const services = Object.entries(options.services ?? {}).map(([name, service]) =>
    planService(name, service),
  );
  const serviceCalls = planServiceCalls(options, services);
  const snapshots = planSnapshots(options.events ?? {});
  const operations = services.flatMap((service) => service.operations);
  if (!snapshots.length && !operations.length)
    throw new TypeError('Expected at least one operation or snapshot');
  const streams = operations.some(({ endpoint }) => 'stream' in endpoint);
  const runtime: Record<string, string> = {
    'StitchValues.swift': runtimeValues,
    'StitchErrors.swift': runtimeErrors,
    'StitchTransport.swift': runtimeTransport,
    'StitchClient.swift': runtimeClient,
    'StitchStub.swift': streams ? runtimeStub + runtimeStubStreams : runtimeStub,
    ...(streams && { 'StitchStream.swift': runtimeStream }),
    ...(operations.some(servesLiveFeed) && { 'StitchLiveFeed.swift': runtimeFeed }),
    ...(options.unixSocket && { 'StitchUnixSocket.swift': runtimeUnixSocket }),
    ...(options.serviceCalls && { 'StitchServiceCalls.swift': runtimeService }),
    ...(options.ownerCheck && { 'StitchOwnerCheck.swift': runtimeOwnerCheck }),
    ...(snapshots.length && { 'StitchSnapshots.swift': runtimeSnapshots }),
  };
  const own = Object.values(runtime).join('\n');
  // Declared beside the runtime, the namespace would stand in for whatever the runtime means by it.
  if (new RegExp(`\\b${namespace}\\b`).test(own.replace(/^ *\/\/\/.*$/gm, '')))
    throw new TypeError(`namespace: ${namespace} is a name the generated client uses`);
  const watched = new Set<string>();
  for (const { event, location } of snapshots) {
    const names = [`${event}Request`, `watch${capital(event)}`];
    if (names.some((name) => watched.has(name)))
      throw new TypeError(`${location}: another event has the same Swift name`);
    for (const name of names) watched.add(name);
  }
  const types = new SwiftTypes(
    new Set(
      [
        ...own.matchAll(
          /^ *(?:public |private )?(?:struct|enum|protocol|final class) (\w+)/gm,
        ),
      ].flatMap(([, name]) => (name ? [name] : [])),
    ),
  );

  for (const { operations: own, property } of services) {
    const methods = new Set(own.map((operation) => operation.method));
    for (const operation of own.filter(servesLiveFeed))
      if (methods.has(followName(operation)))
        throw new TypeError(
          `services.${property}: ${followName(operation)} is the reader of a live feed and an operation`,
        );
  }

  const properties = new Set(['transport', 'retries']);
  for (const { property } of services) {
    if (properties.has(property))
      throw new TypeError(`services.${property}: the client already has this property`);
    properties.add(property);
  }
  for (const [name, schema] of Object.entries(options.types ?? {})) {
    const { sides, refusal } = describedSides(schema, `types.${name}`);
    if (!sides.length) throw refusal;
    for (const { shape } of sides) types.pin(name, shape);
  }
  for (const [name, value] of Object.entries(options.schemas ?? {})) {
    if (!isSchema(value)) continue;
    for (const { io, shape } of describedSides(value, `schemas.${name}`).sides)
      types.suggest(name, shape, io);
  }
  for (const service of services)
    types.reserve(service.type, `services.${service.property}`);
  for (const { params, input, output } of operations) {
    // An input without fields is not asked for, so it needs no type.
    const silent = input?.shape.kind === 'object' && !input.shape.fields.length;
    for (const root of [params, silent ? undefined : input, output])
      if (root) types.root(root);
  }
  for (const snapshot of snapshots) types.root(snapshot);
  const declared = types.settle();

  const bodies = new Map<string, string[]>(
    Object.entries(runtime).map(([name, body]) => [name, [body]]),
  );
  const names = new Map<string, string>();
  const add = (name: string, body: string) => {
    // One module, and often one case-insensitive disk: names that differ in case are one file.
    const file = names.get(name.toLowerCase()) ?? name;
    names.set(name.toLowerCase(), file);
    bodies.set(file, [...(bodies.get(file) ?? []), body]);
  };
  add(
    `${namespace}.swift`,
    [
      `/// The types of the contract.\npublic enum ${namespace} {}`,
      ...(services.length
        ? [
            `extension StitchClient {\n${services
              .map(
                ({ property, type }) =>
                  `    public var ${quoted(property)}: ${namespace}.${type} { .init(client: self) }`,
              )
              .join('\n')}\n}`,
          ]
        : []),
      ...(snapshots.length
        ? [
            `extension StitchSnapshotClient {\n${snapshots
              .map((snapshot) => snapshotSource(types, namespace, snapshot))
              .join('\n\n')}\n}`,
          ]
        : []),
      ...(serviceCalls ? [serviceCalls] : []),
      codesSource(services),
    ].join('\n\n'),
  );
  for (const service of services)
    add(`${namespace}+${service.type}.swift`, serviceSource(types, namespace, service));
  const groups = new Map<string, NamedSource[]>();
  const put = (group: string, member: NamedSource) =>
    groups.set(group, [...(groups.get(group) ?? []), member]);
  for (const type of declared.types)
    put(type.group ?? 'Shared', {
      name: type.name ?? '',
      source: declaration(types, type, hashable),
    });
  for (const { name, group, type } of declared.aliases)
    put(group, { name, source: `public typealias ${name} = ${type}` });
  for (const [group, members] of groups)
    for (const { suffix, sources } of splitSources(members))
      add(
        `${namespace}+${group}Types${suffix}.swift`,
        `extension ${namespace} {\n\n${sources.join('\n\n')}\n\n}`,
      );
  const files = Object.fromEntries(
    [...bodies]
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([name, parts]) => [name, swiftFile(parts.join('\n\n'), access)]),
  );
  if (options.check) assertCurrent(files, options.check);
  return files;
}
