/**
 * Composable contract endpoint fragments across multiple files.
 *
 * Large contracts share one `meta.prefix` while spanning multiple domain
 * modules. `defineEndpoints` checks every endpoint (including excess keys) at
 * the declaration site while preserving literal types, and `composeEndpoints`
 * merges fragments into one contract map while refusing duplicate operation
 * names both at compile time and at runtime.
 */
import { setOwnMember } from '../internal/own-member';
import { isUnsafeKey } from '../internal/safe-json';
import { isRecord } from '../internal/typed';
import type { EndpointDef } from './define';

type KnownEndpointKey = EndpointDef extends infer U
  ? U extends unknown
    ? keyof U
    : never
  : never;

type ExactEndpoint<TEndpoint> = {
  readonly [P in Exclude<keyof TEndpoint, KnownEndpointKey>]: never;
};

type ExactEndpoints<T> = {
  readonly [K in keyof T]: ExactEndpoint<T[K]>;
};

type EndpointFragment = Record<string, EndpointDef>;

type Flatten<T> = { [K in keyof T]: T[K] };

type ComposedFragments<
  TFragments extends readonly EndpointFragment[],
  TAcc extends Record<string, unknown> = Record<never, never>,
> = TFragments extends readonly [
  infer Head extends EndpointFragment,
  ...infer Tail extends readonly EndpointFragment[],
]
  ? ComposedFragments<Tail, TAcc & Head>
  : Flatten<TAcc>;

type AssertUniqueFragments<
  TFragments extends readonly EndpointFragment[],
  TSeen extends PropertyKey = never,
> = TFragments extends readonly [
  infer Head extends EndpointFragment,
  ...infer Tail extends readonly EndpointFragment[],
]
  ? readonly [
      ExactEndpoints<Head> & {
        readonly [K in keyof Head & TSeen]: never;
      },
      ...AssertUniqueFragments<Tail, TSeen | keyof Head>,
    ]
  : readonly [];

/**
 * Define a standalone fragment of contract endpoints in its own module.
 *
 * Preserves literal method, path, schema, exposure, and refusal types while
 * catching misspelled or unknown endpoint fields directly at the declaration
 * site instead of deferring errors to `defineContract`.
 */
export function defineEndpoints<const T extends Record<string, EndpointDef>>(
  endpoints: T & {
    readonly [K in keyof NoInfer<T>]: {
      readonly [P in Exclude<
        keyof NoInfer<T>[K],
        EndpointDef extends infer U ? (U extends unknown ? keyof U : never) : never
      >]: never;
    };
  },
): T {
  return endpoints;
}

/**
 * Merge endpoint fragments into one contract endpoint map, preserving every
 * fragment's literal types and refusing duplicate operation names both at
 * compile time and at runtime.
 */
export function composeEndpoints<const TFragments extends readonly EndpointFragment[]>(
  ...fragments: TFragments & AssertUniqueFragments<NoInfer<TFragments>>
): ComposedFragments<TFragments>;
export function composeEndpoints(
  ...fragments: readonly EndpointFragment[]
): Record<string, EndpointDef> {
  const merged: Record<string, EndpointDef> = {};
  const seen = new Set<string>();
  for (const fragment of fragments) {
    if (!isRecord(fragment)) {
      throw new TypeError(
        '[stitchkit] composeEndpoints: every fragment must be a plain object',
      );
    }
    const proto: unknown = Object.getPrototypeOf(fragment);
    if (proto !== Object.prototype && proto !== null) {
      throw new TypeError(
        '[stitchkit] composeEndpoints: every fragment must be a plain object',
      );
    }
    for (const key of Object.keys(fragment)) {
      if (isUnsafeKey(key) || key === 'constructor' || key === 'prototype') {
        throw new TypeError(
          `[stitchkit] composeEndpoints: forbidden endpoint name "${key}"`,
        );
      }
      if (seen.has(key)) {
        throw new Error(`[stitchkit] composeEndpoints: duplicate endpoint name "${key}"`);
      }
      seen.add(key);
      const endpoint = fragment[key];
      if (endpoint !== undefined) {
        setOwnMember(merged, key, endpoint);
      }
    }
  }
  return merged;
}
