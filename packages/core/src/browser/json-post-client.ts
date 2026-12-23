import type { z } from 'zod';
import type {
  ClientRequestOptions,
  EndpointFn,
  TypedHttpClient,
} from '../contract/client-types';
import type { EndpointDef, PathParams } from '../contract/define';
import { parseRoutePattern } from '../internal/route-pattern';
import { callRuntimeHandler } from '../internal/typed';
import {
  buildScopedRegistry,
  type ClientConfig,
  type ClientContract,
  type ClientRegistryValue,
  createClient,
  type RegistryScope,
} from './client';
import { endpointHasArguments } from './client-arguments';
import type { HttpClient } from './http';

type Options = Pick<ClientRequestOptions, 'signal'> & {
  [K in Exclude<keyof ClientRequestOptions, 'signal'>]?: never;
};
type Empty = Record<string, never>;
// Inspect each variant separately. Disjoint object unions have no common
// keys, but each branch can still require an argument.
type Wire<Value> = Value extends undefined
  ? Empty
  : Value extends readonly unknown[]
    ? never
    : Value extends object
      ? keyof Value extends never
        ? Empty
        : Value
      : never;
type Input<E> = E extends { input: infer Schema extends z.ZodType }
  ? Wire<z.input<Schema>>
  : Empty;
type Args<E> =
  Empty extends Input<E>
    ? [input?: Input<E>, options?: Options]
    : [input: Input<E>, options?: Options];

type Post<E extends EndpointDef> = E extends {
  method: 'POST';
  params?: never;
  multipart?: never;
  stream?: never;
  rawResponse?: never;
  rawBody?: never;
}
  ? keyof PathParams<E['path']> extends never
    ? E
    : never
  : never;
type Methods<C> = C extends readonly (infer Member)[]
  ? Methods<Member>
  : C extends ClientContract
    ? {
        [K in keyof TypedHttpClient<C['endpoints']> & keyof C['endpoints'] & string]: [
          Post<C['endpoints'][K]>,
        ] extends [never]
          ? never
          : { name: K; endpoint: C['endpoints'][K] };
      }[keyof TypedHttpClient<C['endpoints']> & keyof C['endpoints'] & string]
    : never;

/** One static JSON POST surface per namespace, named so SDK declarations stay small. */
export type JsonPostClients<T extends Record<string, ClientRegistryValue>> = {
  [N in keyof T]: {
    [M in Methods<T[N]> as M['name']]: (
      ...args: Args<M['endpoint']>
    ) => ReturnType<EndpointFn<M['endpoint']>>;
  };
};

// Distribute over the possible schemas, keeping each one's entire output together.
// An output accepted only by a different schema is unsafe to send back.
type CanPrepare<Schema> = Schema extends z.ZodType
  ? [z.output<Schema>] extends [Wire<z.input<Schema>>]
    ? true
    : false
  : true;

type Prepared<Response> =
  | { success: true; call(): Promise<Response> }
  | { success: false; error: z.ZodError };

type Invocation<N, M, Result> = M extends {
  name: infer Name;
  endpoint: infer E extends EndpointDef;
}
  ? M & {
      namespace: N;
      input: Input<E>;
      options: Options;
    } & Dispatch<N, Name, E, Result & Awaited<ReturnType<EndpointFn<E>>>>
  : never;

interface Dispatch<N, Name, E extends EndpointDef, Response> {
  /**
   * Parse once. Require an impossible argument when any output is not wire
   * input for this endpoint. Unlike a this parameter, arity survives extraction.
   */
  prepare(
    ...args: CanPrepare<E['input']> extends true ? [] : [incompatibleWireInput: never]
  ): Promise<Prepared<Response>>;
  /** Forward the original request, optionally replacing its signal. */
  call(input?: undefined, options?: Options): Promise<Response>;
  /** Narrow before replacing the input. Intersecting two unrelated object inputs is unsafe. */
  call(
    this: { namespace: N; name: Name },
    input: Input<E>,
    options?: Options,
  ): Promise<Response>;
}

/** The adapter controls admission, normalization and error mapping. Only call() sends. */
export type JsonPostAdapter<T extends Record<string, ClientRegistryValue>> = <Result>(
  operation: {
    [N in keyof T]: Invocation<N, Methods<T[N]>, Result>;
  }[keyof T],
) => Promise<Result>;

function optionsOf(options: Options = {}): Options {
  if (Object.keys(options).some((key) => key !== 'signal'))
    throw new TypeError('JSON POST clients accept only the signal option');
  return { signal: options.signal };
}

function projectMethod(
  namespace: string,
  name: string,
  endpoint: EndpointDef,
  method: unknown,
  adapt: unknown,
) {
  if (
    endpoint.method !== 'POST' ||
    endpoint.params ||
    parseRoutePattern(endpoint.path).length > 0 ||
    endpoint.multipart ||
    ('stream' in endpoint && endpoint.stream) ||
    endpoint.rawResponse ||
    endpoint.rawBody
  )
    throw new TypeError(`${namespace}.${name} must be a static JSON POST`);
  if (
    typeof method !== 'function' ||
    !('withOptions' in method) ||
    typeof method.withOptions !== 'function'
  )
    throw new TypeError(`Missing HTTP method ${namespace}.${name}`);
  const send = method.withOptions;
  const takesInput = endpointHasArguments(endpoint);
  return async (input: unknown = {}, supplied?: Options) => {
    const options = optionsOf(supplied);
    const dispatch = (wire: unknown, delivery: Options) =>
      takesInput ? send(wire, optionsOf(delivery)) : send(optionsOf(delivery));
    return callRuntimeHandler(adapt, {
      namespace,
      name,
      endpoint,
      input,
      options,
      call: (wire = input, delivery = options) => dispatch(wire, delivery),
      async prepare() {
        const parsed = endpoint.input
          ? await endpoint.input.safeParseAsync(input)
          : { success: true, data: input };
        if (!parsed.success) return parsed;
        return { success: true, call: () => dispatch(parsed.data, options) };
      },
    });
  };
}

/**
 * Project a scoped registry for SDKs whose second argument is a signal bag.
 * Keep bare client callback semantics intact and dispatch via the same withOptions.
 */
export function createJsonPostClients<
  const T extends Record<string, ClientRegistryValue>,
>(
  contracts: T,
  configOrClient: ClientConfig | HttpClient,
  scopeConfigs: {
    [S in RegistryScope<T[keyof T]>]: {
      pathPrefix?: string;
      bound?: never;
      stripPrefixKeys?: never;
    };
  },
  adapt: JsonPostAdapter<T>,
): JsonPostClients<T> {
  return buildScopedRegistry<JsonPostClients<T>>(
    contracts,
    scopeConfigs,
    'client',
    (contract, config, namespace) => {
      if (
        config.bound !== undefined ||
        config.stripPrefixKeys !== undefined ||
        typeof config.pathPrefix === 'function' ||
        parseRoutePattern(`/${config.pathPrefix ?? ''}/${contract.meta.prefix}`).length >
          0
      )
        throw new TypeError(
          `JSON POST namespace "${namespace}" needs a static prefix and unbound arguments`,
        );
      const client = createClient(contract, configOrClient, config);
      return Object.fromEntries(
        Object.entries(client).map(([name, method]) => {
          const endpoint = contract.endpoints[name];
          if (!endpoint) throw new TypeError(`Missing endpoint ${namespace}.${name}`);
          return [name, projectMethod(namespace, name, endpoint, method, adapt)];
        }),
      );
    },
  );
}
