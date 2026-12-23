/**
 * Refresh the OpenRouter non-chat fixtures from OpenRouter's published OpenAPI document.
 *
 *   bun scripts/openrouter-openapi-examples.ts [--source <url-or-file>]
 *   bun x biome format --write tests/fixtures/openrouter-openapi-examples.json
 *
 * It reads the request and response examples OpenRouter publishes for every non-chat operation the
 * `stitchkit/agent-runtime/openrouter` clients call, plus the component examples the speech-to-text
 * diarization fields are defined by, and writes them with the source and capture time to
 * `tests/fixtures/openrouter-openapi-examples.json`. `tests/openrouter-openapi-examples.test.ts`
 * replays every client against them, so a fixture is never written to fit the code. Review the diff
 * of the fixture like any spec change: a moved field is a client change, not a fixture fix.
 *
 * Where OpenRouter publishes a shape without an example (System One `box` questions and answers,
 * `refusal`, image `assets`), it also writes the JSON Schema of those operations to
 * `tests/fixtures/openrouter-openapi-schemas.json`: each root self-contained under `$defs`, a
 * reference outside the operation's own components (`ProviderPreferences`, `TraceConfig`, …) left
 * open as `{}`. A test proves its hand-built example against that schema before replaying it.
 */
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';

const DEFAULT_SOURCE = 'https://openrouter.ai/docs/openapi/openapi.yaml';
const OUTPUT = join(
  import.meta.dir,
  '../tests/fixtures/openrouter-openapi-examples.json',
);
const SCHEMAS_OUTPUT = join(
  import.meta.dir,
  '../tests/fixtures/openrouter-openapi-schemas.json',
);

/** The operations the non-chat clients call, by `METHOD /path` as the document names them. */
const OPERATIONS = [
  'POST /audio/transcriptions',
  'POST /audio/speech',
  'POST /images',
  'POST /videos',
  'GET /videos/{jobId}',
  'POST /embeddings',
  'POST /rerank',
  'POST /systemone',
] as const;

/** Component schemas whose own examples define fields the operation examples leave out. */
const COMPONENTS = ['STTSegment', 'STTWord', 'STTUsage', 'STTUrlInputAudio'] as const;

/** Schemas written whole, with their own family of components (`prefix`) inlined under `$defs`. */
const SCHEMA_ROOTS = [
  { name: 'DecisionsRequest', prefix: 'Decisions' },
  { name: 'DecisionsResponse', prefix: 'Decisions' },
] as const;

const COMPONENT_REF = /^#\/components\/schemas\/(.+)$/u;

/** Rewrite `$ref`s: a component of the family → `#/$defs/<name>` (collected), any other → `{}`. */
function selfContained(
  node: unknown,
  prefix: string,
  defs: Set<string>,
  open: Set<string>,
): unknown {
  if (Array.isArray(node))
    return node.map((item) => selfContained(item, prefix, defs, open));
  if (node === null || typeof node !== 'object') return node;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(node)) {
    if (key === 'example' || key === 'discriminator') continue;
    if (key === '$ref' && typeof value === 'string') {
      const name = COMPONENT_REF.exec(value)?.[1] ?? value;
      if (name.startsWith(prefix)) {
        defs.add(name);
        out.$ref = `#/$defs/${name}`;
      } else {
        open.add(name);
      }
      continue;
    }
    out[key] = selfContained(value, prefix, defs, open);
  }
  return out;
}

const SchemaNode = z.looseObject({
  $ref: z.string().optional(),
  example: z.unknown().optional(),
});
const MediaNode = z.looseObject({
  example: z.unknown().optional(),
  schema: SchemaNode.optional(),
});
const OperationNode = z.looseObject({
  requestBody: z
    .looseObject({ content: z.record(z.string(), MediaNode).optional() })
    .optional(),
  responses: z.record(
    z.string(),
    z.looseObject({ content: z.record(z.string(), MediaNode).optional() }),
  ),
});
const DocumentNode = z.looseObject({
  info: z.looseObject({ version: z.string() }),
  paths: z.record(z.string(), z.record(z.string(), z.unknown())),
  components: z.looseObject({ schemas: z.record(z.string(), SchemaNode) }),
});
type DocumentNode = z.infer<typeof DocumentNode>;

function exampleOf(
  doc: DocumentNode,
  media: z.infer<typeof MediaNode> | undefined,
): unknown {
  if (media === undefined) return undefined;
  if (media.example !== undefined) return media.example;
  const ref = media.schema?.$ref;
  if (ref === undefined) return media.schema?.example;
  return doc.components.schemas[ref.split('/').at(-1) ?? '']?.example;
}

async function readSource(source: string): Promise<string> {
  if (!/^https?:\/\//u.test(source)) return Bun.file(source).text();
  const response = await fetch(source, { signal: AbortSignal.timeout(60_000) });
  if (!response.ok) throw new Error(`${source} answered HTTP ${response.status}`);
  return response.text();
}

const sourceFlag = process.argv.indexOf('--source');
const source =
  sourceFlag >= 0 ? (process.argv[sourceFlag + 1] ?? DEFAULT_SOURCE) : DEFAULT_SOURCE;
const doc = DocumentNode.parse(Bun.YAML.parse(await readSource(source)));

const operations: Record<
  string,
  { status: number; request?: unknown; response?: unknown }
> = {};
for (const key of OPERATIONS) {
  const [method = '', path = ''] = key.split(' ');
  const operation = OperationNode.parse(doc.paths[path]?.[method.toLowerCase()]);
  const success = Object.keys(operation.responses).find((code) => /^2\d\d$/u.test(code));
  if (success === undefined) throw new Error(`${key} documents no 2xx response`);
  const request = exampleOf(doc, operation.requestBody?.content?.['application/json']);
  const response = exampleOf(
    doc,
    operation.responses[success]?.content?.['application/json'],
  );
  operations[key] = {
    status: Number(success),
    ...(request !== undefined && { request }),
    ...(response !== undefined && { response }),
  };
}

const components: Record<string, unknown> = {};
for (const name of COMPONENTS) {
  const example = doc.components.schemas[name]?.example;
  if (example === undefined) throw new Error(`component ${name} has no example`);
  components[name] = example;
}

const fixture = {
  source,
  apiVersion: doc.info.version,
  capturedAt: new Date().toISOString(),
  operations,
  components,
};
writeFileSync(OUTPUT, `${JSON.stringify(fixture, null, 2)}\n`);

const schemas: Record<string, unknown> = {};
const openRefs = new Set<string>();
for (const { name, prefix } of SCHEMA_ROOTS) {
  const defs = new Set<string>();
  const root = selfContained(doc.components.schemas[name], prefix, defs, openRefs);
  const collected: Record<string, unknown> = {};
  for (
    let pending = [...defs];
    pending.length > 0;
    pending = [...defs].filter((d) => !(d in collected))
  ) {
    for (const def of pending) {
      if (doc.components.schemas[def] === undefined)
        throw new Error(`no component ${def}`);
      collected[def] = selfContained(doc.components.schemas[def], prefix, defs, openRefs);
    }
  }
  schemas[name] = { ...z.looseObject({}).parse(root), $defs: collected };
}
writeFileSync(
  SCHEMAS_OUTPUT,
  `${JSON.stringify({ source, apiVersion: doc.info.version, capturedAt: fixture.capturedAt, openReferences: [...openRefs].sort(), schemas }, null, 2)}\n`,
);
console.log(
  `wrote ${OUTPUT}: ${OPERATIONS.length} operations, ${COMPONENTS.length} components; ${SCHEMAS_OUTPUT}: ${SCHEMA_ROOTS.length} schemas`,
);
