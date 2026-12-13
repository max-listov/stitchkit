import type { ContractDef, EndpointDef } from '../contract/define';
import { inputIsQuery } from '../internal/http-input';
import { joinRoutePath, parseRoutePattern } from '../internal/route-pattern';
import { isRecord } from '../internal/typed';
import { defineSnapshot, type SnapshotDefinition } from '../realtime/snapshot';
import {
  capital,
  identifier,
  objectFields,
  SwiftModels,
  swiftSchema,
  swiftString,
} from './swift-models';

export interface SwiftSDKOptions {
  /** Exact endpoint keys from the contract. */
  readonly operations: readonly string[];
  /** A subset of top-level response fields, keyed by operation. */
  readonly projections?: Readonly<Record<string, readonly string[]>>;
  /** Named, one-way snapshot routes. */
  readonly events?: Readonly<Record<string, SnapshotDefinition>>;
  /** Fail on drift from checked-in Swift source. */
  readonly check?: string;
}

const prelude = `// Generated from the contract. Regenerate to update.
import Foundation
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif

public enum StitchClientError: Error {
    case invalidURL, invalidFrame, nonHTTPResponse
    case http(Int)
    case snapshotEnded(httpStatus: Int?, closeCode: Int?)
}

public struct StitchClient: Sendable {
    private let baseURL: URL
    private let authorize: @Sendable (URLRequest) async throws -> URLRequest
    private let transport: @Sendable (URLRequest) async throws -> (Data, URLResponse)

    public init(
        baseURL: URL,
        authorize: @escaping @Sendable (URLRequest) async throws -> URLRequest,
        transport: @escaping @Sendable (URLRequest) async throws -> (Data, URLResponse)
    ) {
        self.baseURL = baseURL
        self.authorize = authorize
        self.transport = transport
    }

    private func escape(_ value: String) throws -> String {
        let safe = CharacterSet(charactersIn: "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~")
        guard let encoded = value.addingPercentEncoding(withAllowedCharacters: safe) else {
            throw StitchClientError.invalidURL
        }
        return encoded
    }

    private func segment(_ value: String) throws -> String {
        guard !value.isEmpty, value != ".", value != ".." else { throw StitchClientError.invalidURL }
        return try escape(value)
    }

    private func makeURL(_ path: String, query: [String] = [], socket: Bool = false) throws -> URL {
        guard var parts = URLComponents(url: baseURL, resolvingAgainstBaseURL: false),
              parts.host != nil, parts.user == nil, parts.password == nil, parts.query == nil,
              parts.fragment == nil, parts.scheme == "https" || parts.scheme == "http"
        else { throw StitchClientError.invalidURL }
        if socket { parts.scheme = parts.scheme == "https" ? "wss" : "ws" }
        if parts.percentEncodedPath.hasSuffix("/") { parts.percentEncodedPath.removeLast() }
        parts.percentEncodedPath += path
        if !query.isEmpty { parts.percentEncodedQuery = query.joined(separator: "&") }
        guard let url = parts.url else { throw StitchClientError.invalidURL }
        return url
    }
`;

function wireScalar(schema: Record<string, unknown>, expression: string, location: string) {
  if (schema.enum || schema.const !== undefined) return `${expression}.rawValue`;
  switch (schema.type) {
    case 'string':
      return expression;
    case 'integer':
    case 'boolean':
    case 'number':
      return `String(${expression})`;
    default:
      throw new TypeError(`${location}: expected scalar URL value`);
  }
}

function queryLines(schema: Record<string, unknown>, location: string) {
  const lines = ['var query: [String] = []'];
  for (const field of objectFields(schema, location)) {
    const member = `input.\`${field.name}\``;
    const array = field.schema.type === 'array';
    const item = array ? field.schema.items : field.schema;
    if (!isRecord(item)) throw new TypeError(`${location}.${field.name}: invalid array`);
    const value = field.required ? member : 'value';
    const scalar = wireScalar(item, array ? 'element' : value, `${location}.${field.name}`);
    let statement = `query.append(${swiftString(`${field.name}=`)} + (try escape(${scalar})))`;
    if (array) statement = `for element in ${value} { ${statement} }`;
    lines.push(field.required ? statement : `if let value = ${member} { ${statement} }`);
  }
  return lines;
}

function method(
  models: SwiftModels,
  name: string,
  prefix: string,
  endpoint: EndpointDef,
  projection?: readonly string[],
) {
  const location = `${prefix}.${name}`;
  if (
    endpoint.multipart ||
    endpoint.rawResponse ||
    endpoint.rawBody ||
    'stream' in endpoint ||
    !endpoint.output ||
    (endpoint.expose && !endpoint.expose.includes('HTTP'))
  )
    throw new TypeError(`${location}: expected an HTTP operation with a JSON response`);
  const root = capital(identifier(name, location));
  models.reserve(root, location);
  const args: string[] = [];
  const lines: string[] = [];
  const path = joinRoutePath(prefix, endpoint.path);
  const params = parseRoutePattern(path);
  const substitutions = new Map<number, string>();
  if (params.length || endpoint.params) {
    if (!endpoint.params) throw new TypeError(`${location}.params: missing schema`);
    const schema = swiftSchema(endpoint.params, 'input', `${location}.params`);
    const fields = objectFields(schema, `${location}.params`);
    if (fields.length !== params.length)
      throw new TypeError(`${location}.params: path mismatch`);
    args.push(`params: ${models.emit(schema, `${root}Params`, `${location}.params`)}`);
    for (const param of params) {
      const field = fields.find((f) => f.name === param.name);
      const at = `${location}.params.${param.name}`;
      if (!field?.required || param.kind !== 'segment')
        throw new TypeError(`${at}: expected required path segment`);
      const scalar = wireScalar(field.schema, `params.\`${param.name}\``, at);
      substitutions.set(param.segmentIndex + 1, `(try segment(${scalar}))`);
    }
  }
  const route = path.split('/').map((part, index) => {
    const scalar = substitutions.get(index);
    if (scalar) return scalar;
    if (!/^[a-zA-Z0-9._~-]*$/.test(part) || part === '.' || part === '..')
      throw new TypeError(`${location}: unsupported literal path segment`);
    return swiftString(part);
  });
  const query = endpoint.input && inputIsQuery(endpoint.method);
  if (endpoint.input) {
    const schema = swiftSchema(endpoint.input, 'input', `${location}.input`);
    args.push(`input: ${models.emit(schema, `${root}Input`, `${location}.input`)}`);
    if (query) lines.push(...queryLines(schema, `${location}.input`));
  }
  const result = models.emit(
    swiftSchema(endpoint.output, 'output', `${location}.output`),
    `${root}Output`,
    `${location}.output`,
    projection,
  );
  lines.push(
    `let path = [${route.join(', ')}].joined(separator: "/")`,
    `var request = URLRequest(url: try makeURL(path${query ? ', query: query' : ''}))`,
    `request.httpMethod = ${swiftString(endpoint.method)}`,
  );
  if (endpoint.input && !query)
    lines.push(
      'request.setValue("application/json", forHTTPHeaderField: "Content-Type")',
      'request.httpBody = try JSONEncoder().encode(input)',
    );
  lines.push(
    'let (data, response) = try await transport(authorize(request))',
    'guard let http = response as? HTTPURLResponse else { throw StitchClientError.nonHTTPResponse }',
    'guard (200..<300).contains(http.statusCode) else { throw StitchClientError.http(http.statusCode) }',
    `return try JSONDecoder().decode(${result}.self, from: data)`,
  );
  return `    public func \`${name}\`(${args.join(', ')}) async throws -> ${result} {
        ${lines.join('\n        ')}
    }`;
}

const watchSnapshot = `    private func watchSnapshot<Value: Decodable & Sendable>(
        _ request: URLRequest, session: URLSession, maxBytes: Int,
        next: @Sendable (Value) async throws -> Void
    ) async throws {
        try Task.checkCancellation()
        let socket = session.webSocketTask(with: request)
        socket.maximumMessageSize = maxBytes
        defer { socket.cancel(with: .goingAway, reason: nil) }
        try await withTaskCancellationHandler(operation: {
            try Task.checkCancellation()
            socket.resume()
            while true {
                try Task.checkCancellation()
                let frame: URLSessionWebSocketTask.Message
                do {
                    frame = try await socket.receive()
                } catch {
                    // Capture the peer's outcome before local cleanup changes the task.
                    let status = (socket.response as? HTTPURLResponse)?.statusCode
                    let code = socket.closeCode
                    try Task.checkCancellation()
                    throw StitchClientError.snapshotEnded(
                        httpStatus: status, closeCode: code == .invalid ? nil : code.rawValue
                    )
                }
                try Task.checkCancellation()
                guard case let .string(text) = frame, text.utf8.count <= maxBytes,
                      let value = try? JSONDecoder().decode(Value.self, from: Data(text.utf8))
                else { throw StitchClientError.invalidFrame }
                try Task.checkCancellation()
                try await next(value)
            }
        }, onCancel: { socket.cancel(with: .goingAway, reason: nil) })
    }`;

function event(models: SwiftModels, name: string, definition: SnapshotDefinition) {
  const location = `events.${name}`;
  const root = capital(identifier(name, location));
  models.reserve(`Watch${root}`, location);
  models.reserve(`${root}Request`, location);
  const type = models.emit(
    swiftSchema(definition.schema, 'output', location),
    `${root}Snapshot`,
    location,
  );
  return `    public func ${name}Request() async throws -> URLRequest {
        let url = try makeURL(${swiftString(definition.path)}, socket: true)
        let request = try await authorize(URLRequest(url: url))
        guard request.url == url else { throw StitchClientError.invalidURL }
        return request
    }

    public func watch${root}(session: URLSession, next: @Sendable (${type}) async throws -> Void) async throws {
        try Task.checkCancellation()
        let request = try await ${name}Request()
        try await watchSnapshot(request, session: session, maxBytes: ${definition.maxBytes}, next: next)
    }`;
}

/** Generate one dependency-free Foundation client from selected JSON operations and snapshots. */
export function generateSwiftSDK(contract: ContractDef, options: SwiftSDKOptions): string {
  const models = new SwiftModels();
  const methods: string[] = [];
  for (const key of Object.keys(options.projections ?? {})) {
    if (!options.operations.includes(key))
      throw new TypeError(`${key}: projection for unselected operation`);
  }
  for (const key of options.operations.toSorted()) {
    const endpoint = contract.endpoints[key];
    if (!Object.hasOwn(contract.endpoints, key) || !endpoint)
      throw new TypeError(`${contract.meta.prefix}.${key}: unknown operation`);
    methods.push(
      method(models, key, contract.meta.prefix, endpoint, options.projections?.[key]),
    );
  }
  const events = Object.entries(options.events ?? {});
  if (events.length) methods.push(watchSnapshot);
  for (const [key, definition] of events.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    methods.push(
      event(
        models,
        key,
        defineSnapshot(definition.path, definition.schema, definition.maxBytes),
      ),
    );
  }
  if (!methods.length) throw new TypeError('Expected at least one operation or snapshot');
  const source = [
    prelude,
    methods.join('\n\n'),
    '}',
    '',
    models.declarations.join('\n\n'),
    '',
  ].join('\n');
  if (options.check !== undefined && options.check !== source)
    throw new Error('Generated Swift SDK is stale');
  return source;
}
