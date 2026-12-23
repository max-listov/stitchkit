import type { z } from 'zod';
import type { ToolPresentationSchema } from './flatten';

/**
 * Finite cap per schema-tuple bucket so varying positive-integer depth options
 * never grow a bucket without bound (I10).
 */
const MAX_VARIANTS_PER_SCHEMA = 16;

const NO_SCHEMA: object = Object.freeze({});

export interface CachedPresentation {
  readonly schema: ToolPresentationSchema;
  readonly openedPaths: readonly string[];
}

type ExtendSnapshot = readonly (readonly [string, z.ZodType])[];

interface SchemaTupleBucket {
  extendSnapshot: ExtendSnapshot | undefined;
  readonly full: Map<string, CachedPresentation>;
  readonly preDefaults: Map<string, ToolPresentationSchema>;
}

interface ExtendCompiledBucket {
  snapshot: ExtendSnapshot;
  readonly variants: Map<string, ToolPresentationSchema | undefined>;
}

const tupleCache = new WeakMap<
  object,
  WeakMap<object, WeakMap<object, SchemaTupleBucket>>
>();

const extendCompiledCache = new WeakMap<
  Record<string, z.ZodType>,
  ExtendCompiledBucket
>();

function snapshotExtend(extendSchema: Record<string, z.ZodType>): ExtendSnapshot {
  return Object.entries(extendSchema);
}

function matchesExtendSnapshot(
  snapshot: ExtendSnapshot | undefined,
  extendSchema: Record<string, z.ZodType>,
): boolean {
  if (snapshot === undefined) return false;
  const current = Object.entries(extendSchema);
  if (current.length !== snapshot.length) return false;
  for (let i = 0; i < current.length; i++) {
    const prev = snapshot[i];
    const next = current[i];
    if (!prev || !next || prev[0] !== next[0] || !Object.is(prev[1], next[1]))
      return false;
  }
  return true;
}

function setBounded<K, V>(map: Map<K, V>, key: K, value: V): void {
  if (map.has(key)) map.delete(key);
  else if (map.size >= MAX_VARIANTS_PER_SCHEMA) {
    const oldest = map.keys().next();
    if (!oldest.done) map.delete(oldest.value);
  }
  map.set(key, value);
}

function getOrCreateTupleBucket(
  inputSchema: z.ZodType | undefined,
  paramsSchema: z.ZodType | undefined,
  extendSchema: Record<string, z.ZodType> | undefined,
): SchemaTupleBucket {
  const inputKey = inputSchema ?? NO_SCHEMA;
  const paramsKey = paramsSchema ?? NO_SCHEMA;
  const extendKey = extendSchema ?? NO_SCHEMA;

  let byParams = tupleCache.get(inputKey);
  if (!byParams) {
    byParams = new WeakMap();
    tupleCache.set(inputKey, byParams);
  }
  let byExtend = byParams.get(paramsKey);
  if (!byExtend) {
    byExtend = new WeakMap();
    byParams.set(paramsKey, byExtend);
  }
  let bucket = byExtend.get(extendKey);
  if (!bucket) {
    bucket = {
      extendSnapshot: extendSchema ? snapshotExtend(extendSchema) : undefined,
      full: new Map(),
      preDefaults: new Map(),
    };
    byExtend.set(extendKey, bucket);
    return bucket;
  }
  if (
    extendSchema !== undefined &&
    !matchesExtendSnapshot(bucket.extendSnapshot, extendSchema)
  ) {
    bucket.extendSnapshot = snapshotExtend(extendSchema);
    bucket.full.clear();
    bucket.preDefaults.clear();
  }
  return bucket;
}

export interface PresentationCacheKey {
  readonly inputSchema: z.ZodType | undefined;
  readonly paramsSchema: z.ZodType | undefined;
  readonly extendSchema: Record<string, z.ZodType> | undefined;
  readonly unrepresentable: 'throw' | 'any';
  readonly flatten: boolean;
  readonly recursionDepth: number | undefined;
  readonly nestingDepth: number | undefined;
}

function preDefaultsVariantKey(
  unrepresentable: 'throw' | 'any',
  flatten: boolean,
  recursionDepth: number | undefined,
): string {
  return `${unrepresentable}|${flatten ? 1 : 0}|${recursionDepth ?? ''}`;
}

function fullVariantKey(
  unrepresentable: 'throw' | 'any',
  flatten: boolean,
  recursionDepth: number | undefined,
  nestingDepth: number | undefined,
): string {
  return `${unrepresentable}|${flatten ? 1 : 0}|${recursionDepth ?? ''}|${nestingDepth ?? ''}`;
}

export function getCachedPresentation(
  key: PresentationCacheKey,
): CachedPresentation | undefined {
  const bucket = getOrCreateTupleBucket(
    key.inputSchema,
    key.paramsSchema,
    key.extendSchema,
  );
  return bucket.full.get(
    fullVariantKey(
      key.unrepresentable,
      key.flatten,
      key.recursionDepth,
      key.nestingDepth,
    ),
  );
}

export function setCachedPresentation(
  key: PresentationCacheKey,
  entry: CachedPresentation,
): void {
  const bucket = getOrCreateTupleBucket(
    key.inputSchema,
    key.paramsSchema,
    key.extendSchema,
  );
  setBounded(
    bucket.full,
    fullVariantKey(
      key.unrepresentable,
      key.flatten,
      key.recursionDepth,
      key.nestingDepth,
    ),
    entry,
  );
  if (key.unrepresentable === 'throw') {
    setBounded(
      bucket.full,
      fullVariantKey('any', key.flatten, key.recursionDepth, key.nestingDepth),
      entry,
    );
  }
}

export function getCachedPreDefaultsPresentation(
  key: Omit<PresentationCacheKey, 'nestingDepth'>,
): ToolPresentationSchema | undefined {
  const bucket = getOrCreateTupleBucket(
    key.inputSchema,
    key.paramsSchema,
    key.extendSchema,
  );
  return bucket.preDefaults.get(
    preDefaultsVariantKey(key.unrepresentable, key.flatten, key.recursionDepth),
  );
}

export function setCachedPreDefaultsPresentation(
  key: Omit<PresentationCacheKey, 'nestingDepth'>,
  schema: ToolPresentationSchema,
): void {
  const bucket = getOrCreateTupleBucket(
    key.inputSchema,
    key.paramsSchema,
    key.extendSchema,
  );
  setBounded(
    bucket.preDefaults,
    preDefaultsVariantKey(key.unrepresentable, key.flatten, key.recursionDepth),
    schema,
  );
  if (key.unrepresentable === 'throw') {
    setBounded(
      bucket.preDefaults,
      preDefaultsVariantKey('any', key.flatten, key.recursionDepth),
      schema,
    );
  }
}

export function getOrBuildExtendPresentation(
  extendSchema: Record<string, z.ZodType>,
  unrepresentable: 'throw' | 'any',
  flatten: boolean,
  recursionDepth: number | undefined,
  build: () => ToolPresentationSchema | undefined,
): ToolPresentationSchema | undefined {
  let bucket = extendCompiledCache.get(extendSchema);
  if (!bucket || !matchesExtendSnapshot(bucket.snapshot, extendSchema)) {
    bucket = { snapshot: snapshotExtend(extendSchema), variants: new Map() };
    extendCompiledCache.set(extendSchema, bucket);
  }
  const key = preDefaultsVariantKey(unrepresentable, flatten, recursionDepth);
  if (bucket.variants.has(key)) return bucket.variants.get(key);

  const built = build();
  setBounded(bucket.variants, key, built);
  if (unrepresentable === 'throw') {
    setBounded(
      bucket.variants,
      preDefaultsVariantKey('any', flatten, recursionDepth),
      built,
    );
  }
  return built;
}
