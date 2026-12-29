/** One Swift method per selected operation. */
import { replaysAfterNetworkFailure } from '../../browser/client-executors';
import type { EndpointDef, EndpointStreamDescriptor } from '../../contract/define';
import { DEFAULT_CONTRACT_STREAM_FRAME_BYTES } from '../../contract/stream';
import { inputIsQuery } from '../../internal/http-input';
import { joinRoutePath, parseRoutePattern } from '../../internal/route-pattern';
import { isLiveFeedItemSchema } from '../../live/feed-contract';
import { DEFAULT_STREAM_HEARTBEAT_MS } from '../streaming-route';
import { promiseOf, signature, variantNames } from './declarations';
import { capital, docComment, quoted, swiftName, swiftNames, swiftString } from './names';
import { type SwiftShape, swiftShape, untagged } from './schema';
import { shapeKey } from './shape-key';
import type { SwiftTypes, TypeRoot } from './types';

/** What the typed TypeScript client waits when neither the operation nor the call says. */
const DEFAULT_TIMEOUT_MS = 30_000;
/**
 * The least silence that ends a stream, and how many heartbeats it is otherwise.
 * The number stays in an installed application while the server may slow its
 * heartbeat down or be busy for a while, so it is far above one interval.
 */
const SILENCE_MS = 30_000;
const SILENCE_HEARTBEATS = 3;

export interface PlannedOperation {
  readonly key: string;
  readonly method: string;
  readonly location: string;
  /** The client property it stands under. */
  readonly service: string;
  readonly path: string;
  readonly endpoint: EndpointDef;
  readonly params?: TypeRoot;
  readonly input?: TypeRoot;
  readonly output?: TypeRoot;
}

function refuseUnsupported(endpoint: EndpointDef, location: string) {
  const refuse = (what: string): never => {
    throw new TypeError(`${location}: ${what}`);
  };
  if (endpoint.multipart) refuse('multipart bodies are not supported');
  if (endpoint.rawResponse) refuse('raw responses are not supported');
  if (endpoint.expose && !endpoint.expose.some((transport) => transport === 'HTTP'))
    refuse('the operation is not served over HTTP');
  if ('stream' in endpoint && endpoint.stream?.format === 'sse')
    refuse('SSE streams are not supported, NDJSON is');
}

export function planOperation(
  service: string,
  prefix: string,
  key: string,
  method: string,
  endpoint: EndpointDef,
  projection?: readonly string[],
): PlannedOperation {
  const location = `${service}.${key}`;
  refuseUnsupported(endpoint, location);
  const owner = capital(swiftName(service));
  const name = owner + capital(method.replace(/_$/, ''));
  const [family, ...rest] = key.split(/[^A-Za-z0-9]+/).filter(Boolean);
  const group = family && rest.length ? owner + capital(family) : owner;
  const root = (
    schema: Parameters<typeof swiftShape>[0],
    io: 'input' | 'output',
    side: string,
  ): TypeRoot => {
    const at = `${location}.${side}`;
    const shape = swiftShape(schema, io, at, side === 'output' ? projection : undefined);
    return { shape, name: name + capital(side), group, io, location: at };
  };
  const stream = 'stream' in endpoint ? endpoint.stream : undefined;
  if (projection && !endpoint.output)
    throw new TypeError(`${location}.output: nothing to project`);
  return {
    key,
    method,
    location,
    service: swiftName(service),
    path: joinRoutePath(prefix, endpoint.path),
    endpoint,
    ...(endpoint.params && { params: root(endpoint.params, 'input', 'params') }),
    ...(endpoint.input && { input: root(endpoint.input, 'input', 'input') }),
    ...(endpoint.output && { output: root(endpoint.output, 'output', 'output') }),
    ...(stream && { output: root(stream.item, 'output', 'item') }),
  };
}

function objectFields(root: TypeRoot) {
  if (root.shape.kind !== 'object')
    throw new TypeError(`${root.location}: expected an object`);
  return root.shape.fields;
}

function urlText(shape: SwiftShape, expression: string, location: string) {
  if (shape.kind === 'enum') return `${expression}.rawValue`;
  if (shape.kind === 'scalar' || shape.kind === 'literal')
    return shape.type === 'String' ? expression : `String(${expression})`;
  throw new TypeError(`${location}: expected a scalar in the URL`);
}

function queryLines(input: TypeRoot) {
  const fields = objectFields(input);
  const names = swiftNames(fields.map((field) => field.key));
  const lines = ['var query: [String] = []'];
  for (const field of fields) {
    const at = `${input.location}.${field.key}`;
    const member = `input.${quoted(names.get(field.key) ?? field.key)}`;
    const list = field.shape.kind === 'array' ? field.shape.item : undefined;
    const value = field.required ? member : 'value';
    const text = urlText(list ?? field.shape, list ? 'element' : value, at);
    const name = swiftString(`${encodeURIComponent(field.key)}=`);
    let statement = `query.append(${name} + (try StitchClient.escape(${text})))`;
    if (list) statement = `for element in ${value} { ${statement} }`;
    lines.push(field.required ? statement : `if let value = ${member} { ${statement} }`);
  }
  return lines;
}

/** The path as a Swift expression, each parameter escaped as one segment. */
function pathExpression(operation: PlannedOperation) {
  const { path, location, params } = operation;
  const pattern = parseRoutePattern(path);
  const fields = params ? objectFields(params) : [];
  if (fields.length !== pattern.length)
    throw new TypeError(`${location}.params: path mismatch`);
  const names = swiftNames(fields.map((field) => field.key));
  const segments = new Map<number, string>();
  for (const param of pattern) {
    const at = `${location}.params.${param.name}`;
    const field = fields.find((candidate) => candidate.key === param.name);
    if (!field?.required || param.kind !== 'segment')
      throw new TypeError(`${at}: expected a required path segment`);
    const member = `params.${quoted(names.get(field.key) ?? field.key)}`;
    segments.set(
      param.segmentIndex + 1,
      `(try StitchClient.segment(${urlText(field.shape, member, at)}))`,
    );
  }
  const parts: string[] = [];
  let literal = '';
  path.split('/').forEach((part, index) => {
    if (index) literal += '/';
    const segment = segments.get(index);
    if (segment === undefined) {
      if (!/^[a-zA-Z0-9._~-]*$/.test(part) || part === '.' || part === '..')
        throw new TypeError(`${location}: unsupported literal path segment`);
      literal += part;
      return;
    }
    parts.push(swiftString(literal), segment);
    literal = '';
  });
  if (literal || !parts.length) parts.push(swiftString(literal || '/'));
  return parts.join(' + ');
}

/** Whether an item is the declared terminal, as the Swift cases that are. */
function terminalTest(
  types: SwiftTypes,
  descriptor: EndpointStreamDescriptor,
  item: TypeRoot,
  location: string,
) {
  if (!descriptor.terminal) return undefined;
  const at = `${location}.terminal`;
  const wanted = swiftShape(descriptor.terminal, 'output', at);
  if (shapeKey(item.shape) === shapeKey(wanted)) return '{ _ in true }';
  // The declaration may come from another operation that lists the variants in another order.
  const shape = types.declared(item.shape, item)?.shape;
  const variants = shape?.kind === 'union' ? shape.variants : [];
  const names = variantNames(variants);
  const alternatives =
    wanted.kind === 'union' ? wanted.variants.map((one) => one.shape) : [wanted];
  const cases = alternatives.map((alternative) => {
    const key = shapeKey(untagged(alternative));
    const index = variants.findIndex(
      (variant) => shapeKey(untagged(variant.shape)) === key,
    );
    if (index < 0) throw new TypeError(`${at}: expected variants of the item union`);
    return `.${names[index]}`;
  });
  return `{ switch $0 { case ${cases.join(', ')}: true; default: false } }`;
}

/** The name of the method that follows a live feed. */
export const followName = (operation: PlannedOperation) =>
  `follow${capital(operation.method.replace(/_$/, ''))}`;

export function servesLiveFeed({ endpoint }: PlannedOperation): boolean {
  return (
    'stream' in endpoint &&
    !!endpoint.stream &&
    isLiveFeedItemSchema(endpoint.stream.item)
  );
}

/** The method that keeps the state of a live feed, beside the one that reads its items. */
function followSource(
  types: SwiftTypes,
  operation: PlannedOperation,
  item: TypeRoot,
  parameters: readonly string[],
): string[] {
  const shape = types.declared(item.shape, item)?.shape;
  const variants = shape?.kind === 'union' ? shape.variants : [];
  const names = variantNames(variants);
  const fieldOf = (field: string) => {
    for (const [index, variant] of variants.entries()) {
      const { shape: held } = variant;
      const found =
        held.kind === 'object'
          ? held.fields.find((candidate) => candidate.key === field)
          : undefined;
      if (found) return { name: names[index], type: types.spell(found.shape) };
    }
    throw new TypeError(`${operation.location}.item: expected the items of a live feed`);
  };
  const state = fieldOf('state');
  const change = fieldOf('change');
  const given = parameters.map((parameter) => parameter.slice(0, parameter.indexOf(':')));
  const place = '.init(epoch: item.epoch, seq: item.seq)';
  return [
    '',
    '    /// Follows the feed: the state with every change applied, opened again after a break.',
    '    ///',
    '    /// - Parameter apply: Writes one change into the state.',
    ...signature(
      `    public func ${followName(operation)}`,
      [
        ...parameters,
        `apply: @escaping @Sendable (inout ${state.type}, ${change.type}) throws -> Void`,
      ],
      ` -> AsyncThrowingStream<StitchLive<${state.type}>, any Error> {`,
    ),
    '        StitchClient.follow(',
    `            { self.${quoted(operation.method)}(${given.map((name) => `${name}: ${name}`).join(', ')}) },`,
    '            step: { item in',
    '                switch item {',
    `                case .${state.name}(let item): .state(item.state, ${place})`,
    `                case .${change.name}(let item): .change(item.change, ${place})`,
    '                case .unrecognized: nil',
    '                }',
    '            }, apply: apply)',
    '    }',
  ];
}

const seconds = (milliseconds: number) => String(milliseconds / 1000);

function documentation(operation: PlannedOperation, notes: readonly string[]) {
  const { endpoint } = operation;
  const codes = (endpoint.refuses ?? []).map((refusal) => refusal.code);
  return [
    ...docComment(endpoint.desc, '    '),
    ...(codes.length
      ? [
          '    ///',
          ...docComment(
            `Refuses with ${codes.join(', ')}${endpoint.refusesOthers ? ', and with codes of the program that serves it' : ''}.`,
            '    ',
          ),
        ]
      : []),
    '    ///',
    ...notes.map((note) => `    /// ${note}`),
  ];
}

/** The operation as a value, and the method that calls through it. */
export function operationSource(types: SwiftTypes, operation: PlannedOperation): string {
  const { endpoint, params, input, output, location, method } = operation;
  const query = input && inputIsQuery(endpoint.method);
  const parameters: string[] = [];
  if (params) parameters.push(`params: ${types.spell(params.shape, params.name)}`);
  const fields = input?.shape.kind === 'object' ? input.shape.fields : undefined;
  if (input && fields?.length !== 0) {
    const optional = fields?.every((field) => !field.required) ? ' = .init()' : '';
    parameters.push(`input: ${types.spell(input.shape, input.name)}${optional}`);
  }
  parameters.push('timeout: TimeInterval? = nil');
  const id = swiftString(`${operation.service}.${operation.key}`);
  const verb = swiftString(endpoint.method);
  const limit = seconds(endpoint.timeout ?? DEFAULT_TIMEOUT_MS);
  const repeatable = replaysAfterNetworkFailure(endpoint);
  const queried = query && fields?.length;
  if (query && !fields)
    throw new TypeError(`${input.location}: a query is an object of named fields`);
  const lines = queried ? queryLines(input) : [];
  const path = pathExpression(operation);
  const target = queried
    ? `${path} + (query.isEmpty ? "" : "?" + query.joined(separator: "&"))`
    : path;
  const body =
    input && !query
      ? fields?.length === 0
        ? 'StitchClient.noFields'
        : 'try StitchClient.json(input)'
      : undefined;
  const result = output ? types.spell(output.shape, output.name) : undefined;
  const promise = output && promiseOf(output.shape, '$0');
  const name = quoted(method);
  const indented = (by: string, text: readonly string[]) => text.map((line) => by + line);
  if ('stream' in endpoint && endpoint.stream && output) {
    const { stream } = endpoint;
    const terminal = terminalTest(types, stream, output, location);
    const silence = seconds(
      Math.max(
        SILENCE_MS,
        SILENCE_HEARTBEATS * (stream.heartbeatMs ?? DEFAULT_STREAM_HEARTBEAT_MS),
      ),
    );
    const extras = [
      ...(promise ? [`promise: { ${promise.test} }`] : []),
      ...(terminal
        ? [
            `isTerminal: ${terminal}`,
            `endsAtTerminal: ${stream.completion === 'terminal'}`,
          ]
        : []),
    ];
    const request = `(${target}, ${body ?? 'nil'})`;
    return [
      `    public static let ${name} = StitchStreamOperation<${result}>(`,
      `        ${id}, ${verb}, timeout: ${limit}, silence: ${silence}, repeatable: ${repeatable},`,
      `        rules: .init(maxFrameBytes: ${stream.maxFrameBytes ?? DEFAULT_CONTRACT_STREAM_FRAME_BYTES}, envelope: ${stream.framing !== 'item'}, requiresFinalNewline: ${stream.finalLine === 'require-newline'}))`,
      '',
      ...documentation(operation, [
        `- Parameter timeout: Seconds the stream may take to open; ${limit} by default.`,
        `- Parameter silence: Seconds an open stream may send nothing; ${silence} by default.`,
      ]),
      ...signature(
        `    public func ${name}`,
        [...parameters, 'silence: TimeInterval? = nil'],
        ` -> AsyncThrowingStream<${result}, any Error> {`,
      ),
      `        client.stream(Self.${name}, timeout: timeout, silence: silence${extras.map((extra) => `, ${extra}`).join('')}) {`,
      ...(lines.length
        ? indented('            ', [...lines, `return ${request}`])
        : [`            ${request}`]),
      '        }',
      '    }',
      ...(servesLiveFeed(operation)
        ? followSource(types, operation, output, parameters.slice(0, -1))
        : []),
    ].join('\n');
  }
  const returned = lines.length && result ? 'return ' : '';
  const extras = [
    ...(body ? [`body: ${body}`] : []),
    'timeout: timeout',
    ...(promise ? [`promise: { ${promise.test} }`] : []),
  ];
  return [
    `    public static let ${name} = StitchOperation<${result ?? 'StitchNothing'}>(`,
    `        ${id}, ${verb}, timeout: ${limit}, repeatable: ${repeatable})`,
    '',
    ...documentation(operation, [
      `- Parameter timeout: Seconds to wait for the answer; ${limit} by default.`,
    ]),
    ...signature(
      `    public func ${name}`,
      parameters,
      ` async throws${result ? ` -> ${result}` : ''} {`,
    ),
    ...indented('        ', lines),
    `        ${returned}try await client.call(Self.${name}, ${target}, ${extras.join(', ')})`,
    '    }',
  ].join('\n');
}
