/**
 * OpenAPI 3.1 generation from contracts. A `defineContract` already carries the
 * full type information — Zod `params` / `input` / `output`, `desc`, `method`,
 * `path`, `scope` — so the spec is generated, not hand-maintained: the contract
 * IS the spec. No decorators, no duplicated annotations. → ADR 0018.
 *
 * Schemas are converted through the same single `toJsonSchema` point the tool
 * layer uses (and `jsonSchemaFields`, shared with the CLI `--help` walker), so
 * the JSON Schema in the spec is the JSON Schema the rest of the framework
 * emits — not a divergent code path. A schema with an `id` stands once in
 * `components.schemas`; the others are inlined. → ADR 0372.
 */

import type { MultipartDescriptor } from '../contract/client-types';
import type { DescribedRefusal } from '../contract/operation-refusals';
import { DEFAULT_CONTRACT_STREAM_FRAME_BYTES } from '../contract/stream';
import { inputIsQuery } from '../internal/http-input';
import { jsonResponse } from '../internal/json-response';
import { joinRoutePath, parseTrailingWildcard } from '../internal/route-pattern';
import { jsonSchemaFields, toJsonSchema } from '../json-schema/json-schema';
import { OpenApiSchemas } from './openapi-schemas';
import {
  type OpenApiSecurity,
  type OpenApiSecurityScheme,
  PUBLIC_SCOPE,
  planOpenApiSecurity,
} from './openapi-security';
import type { MethodDef, RawRoute, ServiceDef } from './types';

export interface OpenApiInfo {
  title: string;
  version: string;
  description?: string;
}

export interface OpenApiServer {
  url: string;
  description?: string;
}

export interface OpenApiConfig {
  info: OpenApiInfo;
  /** Flat services, mounted at their own prefix. */
  services?: ServiceDef[];
  /** Grouped services, each mounted under a path prefix (mirrors `RouteGroup`). */
  groups?: Array<{ pathPrefix?: string; services: ServiceDef[] }>;
  /** `servers` block for the spec. */
  servers?: OpenApiServer[];
  /**
   * Emit only the methods this predicate keeps — a curated public spec instead
   * of the whole HTTP surface. The predicate decides the policy (the core stays
   * generic): filter on `method.scope`, `method.meta` (the recommended
   * declarative allowlist — mark endpoints `meta: { public: true }` and keep
   * `(m) => m.meta?.public === true`), `method.key`, anything on the method.
   * Omit to include every HTTP method (the default).
   *
   * This controls what the spec **advertises**, not access — a hidden endpoint
   * is still callable; the auth `scope` gate is the actual guard. Build a
   * separate filtered document for a public route (see the guide).
   */
  includeMethod?: (method: Readonly<MethodDef>) => boolean;
  /**
   * How a caller presents its credential, by the scopes the contracts already
   * declare. Emits `components.securitySchemes` and a `security` requirement on
   * every protected operation, so a generic client knows which header to send.
   * Generation refuses a protected scope with no scheme rather than advertise
   * the endpoint as open. Omit for a document without security metadata.
   */
  security?: OpenApiSecurity;
}

export interface OpenApiDocument {
  openapi: '3.1.0';
  info: OpenApiInfo;
  servers?: OpenApiServer[];
  paths: Record<string, Record<string, unknown>>;
  components?: {
    schemas?: Record<string, Record<string, unknown>>;
    securitySchemes: Record<string, OpenApiSecurityScheme>;
  };
}

const ERROR_ENVELOPE_SCHEMA: Record<string, unknown> = {
  type: 'object',
  properties: {
    error: {
      type: 'object',
      properties: {
        code: { type: 'string' },
        message: { type: 'string' },
        details: {},
        hint: { type: 'string' },
      },
      required: ['code'],
    },
  },
  required: ['error'],
};

/** `:param` → `{param}` for OpenAPI path templating. */
function toOpenApiPath(path: string): string {
  return path.replace(/:([^/]+)/g, '{$1}');
}

/**
 * Convert a Zod schema to JSON Schema for the spec. Uses `unrepresentable: 'any'`
 * so a single unrepresentable field (`z.date()`, `z.bigint()`, …) degrades to
 * `{}` in place instead of throwing and collapsing the whole endpoint's schema;
 * the outer `try` is a last-resort guard for any other conversion failure.
 */
function safeJson(
  schema: Parameters<typeof toJsonSchema>[0] | undefined,
  io: 'input' | 'output',
): Record<string, unknown> {
  if (!schema) return {};
  try {
    return toJsonSchema(schema, io, 'any');
  } catch {
    return {};
  }
}

function errorResponse(description: string): Record<string, unknown> {
  return {
    description,
    content: { 'application/json': { schema: ERROR_ENVELOPE_SCHEMA } },
  };
}

function errorResponses(guarded: boolean): Record<string, unknown> {
  const responses: Record<string, unknown> = {
    '400': errorResponse('Validation error'),
    '500': errorResponse('Server error'),
  };
  if (guarded) {
    responses['401'] = errorResponse('Unauthorized');
    responses['403'] = errorResponse('Forbidden');
  }
  return responses;
}

/**
 * The declared refusals (`refuses`, ADR 0330): each code with its status, retryability and details
 * schema, and one error response per declared status that no other response already documents.
 */
function declaredRefusals(
  refuses: readonly DescribedRefusal[],
  responses: Record<string, unknown>,
  schemas: OpenApiSchemas,
): Record<string, unknown>[] {
  for (const status of new Set(refuses.map((refusal) => String(refusal.status))))
    if (!(status in responses)) responses[status] = errorResponse('Declared refusal');
  return refuses.map((refusal) => ({
    code: refusal.code,
    status: refusal.status,
    retryable: refusal.retryable,
    ...(refusal.message !== undefined && { message: refusal.message }),
    ...(refusal.details !== undefined && {
      details: schemas.take(safeJson(refusal.details, 'output'), 'output'),
    }),
  }));
}

/**
 * A multipart body: the input fields beside one binary property per declared
 * file, with its cardinality, size and media-type policy.
 */
function multipartRequestBody(
  inputSchema: MethodDef['inputSchema'],
  multipart: MultipartDescriptor,
  schemas: OpenApiSchemas,
): Record<string, unknown> {
  const fields = schemas.fields(safeJson(inputSchema, 'input'), 'input');
  const baseProps = Object.fromEntries(fields.map((field) => [field.name, field.schema]));
  const baseRequired = fields.flatMap((field) => (field.required ? [field.name] : []));
  const fileProperties: Record<string, unknown> = {};
  const requiredFiles: string[] = [];
  for (const [field, policy] of Object.entries(multipart.files)) {
    const binary = {
      type: 'string',
      format: 'binary',
      ...(policy.maxBytes !== undefined && { maxLength: policy.maxBytes }),
      ...(policy.contentTypes !== undefined && {
        'x-accepted-content-types': policy.contentTypes,
      }),
    };
    fileProperties[field] =
      policy.multiple === true
        ? {
            type: 'array',
            items: binary,
            minItems: policy.required === false ? 0 : 1,
            ...(policy.maxFiles !== undefined && { maxItems: policy.maxFiles }),
          }
        : binary;
    if (policy.required !== false) requiredFiles.push(field);
  }
  return {
    required: baseRequired.length > 0 || requiredFiles.length > 0,
    content: {
      'multipart/form-data': {
        schema: {
          type: 'object',
          properties: { ...baseProps, ...fileProperties },
          required: [...baseRequired, ...requiredFiles],
        },
      },
    },
  };
}

/**
 * Generate an OpenAPI 3.1 document from contract services. Only methods exposed
 * on HTTP are included — a method whose `expose` omits `'HTTP'` (an MCP/agent
 * only tool) is skipped, matching the router's own route-building rule. Pass
 * `includeMethod` to emit a curated subset (a public spec) instead of the whole
 * surface.
 */
export function generateOpenApiDocument(config: OpenApiConfig): OpenApiDocument {
  const security = config.security ? planOpenApiSecurity(config.security) : undefined;
  const groups = [
    ...(config.services ?? []).map((service) => ({ pathPrefix: undefined, service })),
    ...(config.groups ?? []).flatMap((group) =>
      group.services.map((service) => ({ pathPrefix: group.pathPrefix, service })),
    ),
  ];

  const paths: Record<string, Record<string, unknown>> = {};
  const schemas = new OpenApiSchemas();

  for (const { pathPrefix, service } of groups) {
    for (const [key, method] of Object.entries(service.methods)) {
      if (method.expose && !method.expose.includes('HTTP')) continue;
      // Curation filter — an excluded method's whole `paths[…]` entry is never
      // emitted. It MUST stay ahead of every `schemas.take`: a hidden method's
      // schema would otherwise reach the shared `components.schemas`.
      if (config.includeMethod && !config.includeMethod(method)) continue;

      const servicePath = joinRoutePath(
        '/',
        service.prefix,
        method.path === '/' ? '' : method.path,
      );
      const fullPath = toOpenApiPath(
        pathPrefix ? joinRoutePath(pathPrefix, servicePath) : servicePath,
      );

      const parameters: Array<Record<string, unknown>> = [];
      const trailingWildcard = parseTrailingWildcard(fullPath);
      let wildcardSchema: Record<string, unknown> = { type: 'string' };
      for (const field of schemas.fields(
        safeJson(method.paramsSchema, 'input'),
        'input',
      )) {
        // OpenAPI has no standard multi-segment path parameter. Advertising `*`
        // as a normal `in: path` value would produce an invalid path template;
        // preserve its schema in the explicit extension below instead.
        if (trailingWildcard && field.name === trailingWildcard.name) {
          wildcardSchema = field.schema;
          continue;
        }
        parameters.push({
          name: field.name,
          in: 'path',
          required: true,
          schema: field.schema,
          ...(field.description && { description: field.description }),
        });
      }
      // GET and DELETE carry their input as query parameters (the typed client
      // sends both as query); the body verbs carry it as a request body. One
      // source of truth — `inputIsQuery` — shared with the typed client.
      const inputInQuery = inputIsQuery(method.method);
      if (inputInQuery && method.inputSchema) {
        for (const field of schemas.fields(
          safeJson(method.inputSchema, 'input'),
          'input',
        )) {
          parameters.push({
            name: field.name,
            in: 'query',
            required: field.required,
            schema: field.schema,
            ...(field.description && { description: field.description }),
          });
        }
      }

      const requirement = security?.requirement(
        method.scope,
        `${method.method} ${fullPath}`,
      );
      // With security declared, the requirement is the one answer to "does
      // this need a credential"; without it, the scope name alone says so.
      const guarded = security
        ? requirement !== undefined
        : method.scope !== undefined && method.scope !== PUBLIC_SCOPE;
      const responses: Record<string, unknown> = { ...errorResponses(guarded) };
      if (method.rawResponse) {
        // A raw endpoint has no output schema, but "204 No content" would be a
        // lie — it answers with a body the handler owns. Document the declared
        // media type, falling back to the honest unknown. → ADR 0038.
        responses['200'] =
          method.method === 'HEAD'
            ? { description: 'Headers only' }
            : {
                description: 'Success',
                content: {
                  [method.contentType ?? 'application/octet-stream']: {
                    schema: { type: 'string', format: 'binary' },
                  },
                },
              };
      } else if (method.stream) {
        const mediaType =
          method.stream.format === 'sse' ? 'text/event-stream' : 'application/x-ndjson';
        responses['200'] = {
          description: 'Validated streaming response',
          content: {
            [mediaType]: {
              schema: { type: 'string' },
              'x-stitchkit-item-schema': schemas.take(
                safeJson(method.stream.item, 'output'),
                'output',
              ),
              'x-stitchkit-max-frame-bytes':
                method.stream.maxFrameBytes ?? DEFAULT_CONTRACT_STREAM_FRAME_BYTES,
              'x-stitchkit-terminal-required': Boolean(method.stream.terminal),
              'x-stitchkit-stream-framing': method.stream.framing ?? 'envelope',
              'x-stitchkit-stream-completion': method.stream.completion ?? 'stream-end',
              'x-stitchkit-final-line': method.stream.finalLine ?? 'allow',
            },
          },
        };
      } else if (method.outputSchema) {
        responses[String(method.responseMeta?.status ?? 200)] = {
          description: 'Success',
          content: {
            'application/json': {
              schema: schemas.take(safeJson(method.outputSchema, 'output'), 'output'),
            },
          },
        };
      } else {
        responses[String(method.responseMeta?.status ?? 204)] = {
          description: 'No content',
        };
      }

      const operation: Record<string, unknown> = {
        summary: method.desc,
        operationId: `${service.name}_${key}`,
        'x-stitchkit-scope': method.scope,
        'x-stitchkit-has-input': Boolean(method.inputSchema),
        'x-stitchkit-has-output': Boolean(method.outputSchema || method.stream),
        ...(method.stream && { 'x-stitchkit-stream': true }),
        ...(method.refuses && {
          'x-stitchkit-refusals': declaredRefusals(method.refuses, responses, schemas),
        }),
        ...(method.refusesOthers && { 'x-stitchkit-refuses-others': true }),
        ...(parameters.length > 0 && { parameters }),
        ...(requirement && { security: requirement }),
        responses,
      };
      if (trailingWildcard) {
        operation['x-stitchkit-trailing-wildcard'] = {
          parameter: trailingWildcard.name,
          required: true,
          schema: wildcardSchema,
          description: `Matches zero or more trailing path segments and exposes their '/'-joined remainder as params.${trailingWildcard.name}.`,
        };
      }
      if (!inputInQuery && (method.inputSchema || method.multipart)) {
        if (method.multipart) {
          operation.requestBody = multipartRequestBody(
            method.inputSchema,
            method.multipart,
            schemas,
          );
        } else if (method.inputSchema) {
          // An all-optional body is not required — the runtime parses an empty
          // body as `{}`, so a spec that marks it required would be wrong.
          const converted = safeJson(method.inputSchema, 'input');
          const required = jsonSchemaFields(converted).some((f) => f.required);
          const schema = schemas.take(converted, 'input');
          operation.requestBody = {
            required,
            // A safelisted endpoint reads the same JSON under `text/plain` — the
            // beacon media type — so the document lists both, one schema.
            content: method.safelistedBody
              ? { 'application/json': { schema }, 'text/plain': { schema } }
              : { 'application/json': { schema } },
          };
        }
      }

      const pathItem = paths[fullPath] ?? {};
      pathItem[method.method.toLowerCase()] = operation;
      paths[fullPath] = pathItem;
    }
  }

  const shared = schemas.settle();
  const hasShared = Object.keys(shared).length > 0;
  return {
    openapi: '3.1.0',
    info: config.info,
    ...(config.servers && { servers: config.servers }),
    paths,
    ...((hasShared || security) && {
      components: {
        ...(hasShared && { schemas: shared }),
        securitySchemes: { ...security?.schemes },
      },
    }),
  };
}

/**
 * A `RawRoute` that serves a generated OpenAPI document as JSON — mount it
 * alongside contract routes to expose `/openapi.json`.
 */
export function openApiRoute(path: string, document: OpenApiDocument): RawRoute {
  return {
    method: 'GET',
    path,
    handler: () => jsonResponse(document),
  };
}
