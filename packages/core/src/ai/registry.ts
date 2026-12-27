import type { AiCallOptions, AiProvider } from './capabilities';
import { AiGatewayError } from './errors';
import {
  type AiCapability,
  type AiModelInfo,
  AiModelInfoSchema,
  type AiProviderId,
  AiProviderIdSchema,
} from './schemas';

/** Filter accepted by {@link ProviderRegistry.listModels}. */
export interface ProviderModelFilter {
  readonly provider?: AiProviderId;
  readonly capability?: AiCapability;
}

/** Check whether `provider` implements the requested `capability`. */
export function providerSupportsCapability(
  provider: AiProvider,
  capability: AiCapability,
): boolean {
  switch (capability) {
    case 'tts':
      return provider.capabilities.tts !== undefined;
    case 'stt':
      return provider.capabilities.stt !== undefined;
    case 'text':
      return provider.capabilities.text !== undefined;
    case 'embedding':
    case 'image':
    case 'video':
      return false;
  }
}

/**
 * Layer 1 registry holding named {@link AiProvider} adapters, their declared capabilities and
 * optional live model catalogs.
 */
export interface ProviderRegistry {
  register(provider: AiProvider): void;
  unregister(id: AiProviderId): boolean;
  get(id: AiProviderId): AiProvider | undefined;
  require(id: AiProviderId): AiProvider;
  has(id: AiProviderId): boolean;
  list(): readonly AiProvider[];
  listByCapability(capability: AiCapability): readonly AiProvider[];
  supports(id: AiProviderId, capability: AiCapability): boolean;
  listModels(
    filter?: ProviderModelFilter,
    options?: AiCallOptions,
  ): Promise<readonly AiModelInfo[]>;
}

/** Create an in-memory {@link ProviderRegistry} with optional initial providers. */
export function createProviderRegistry(
  initialProviders: readonly AiProvider[] = [],
): ProviderRegistry {
  const providers = new Map<AiProviderId, AiProvider>();

  const register = (provider: AiProvider): void => {
    const parsedId = AiProviderIdSchema.safeParse(provider.id);
    if (!parsedId.success) {
      throw new AiGatewayError(
        `Invalid provider id "${String(provider.id)}": ${parsedId.error.issues.map((issue) => issue.message).join('; ')}`,
        {
          code: 'INVALID_REQUEST',
          cause: parsedId.error,
        },
      );
    }
    const id = parsedId.data;
    if (providers.has(id)) {
      throw new AiGatewayError(`AI provider "${id}" is already registered`, {
        code: 'PROVIDER_ALREADY_REGISTERED',
        provider: id,
      });
    }
    providers.set(id, id === provider.id ? provider : { ...provider, id });
  };

  const requireProvider = (id: AiProviderId): AiProvider => {
    const found = providers.get(id);
    if (found === undefined) {
      throw new AiGatewayError(`AI provider "${id}" is not registered`, {
        code: 'PROVIDER_NOT_FOUND',
        provider: id,
      });
    }
    return found;
  };

  for (const provider of initialProviders) register(provider);

  return {
    register,
    unregister(id) {
      return providers.delete(id);
    },
    get(id) {
      return providers.get(id);
    },
    require: requireProvider,
    has(id) {
      return providers.has(id);
    },
    list() {
      return [...providers.values()];
    },
    listByCapability(capability) {
      return [...providers.values()].filter((provider) =>
        providerSupportsCapability(provider, capability),
      );
    },
    supports(id, capability) {
      const provider = providers.get(id);
      return provider !== undefined && providerSupportsCapability(provider, capability);
    },
    async listModels(filter, options) {
      const resolvedFilter = filter ?? {};
      const targets =
        resolvedFilter.provider !== undefined
          ? [requireProvider(resolvedFilter.provider)]
          : [...providers.values()];
      const results: AiModelInfo[] = [];
      for (const provider of targets) {
        if (
          resolvedFilter.capability !== undefined &&
          !providerSupportsCapability(provider, resolvedFilter.capability)
        ) {
          continue;
        }
        if (provider.listModels === undefined) continue;
        const models = await provider.listModels(resolvedFilter.capability, options);
        for (const model of models) {
          results.push(AiModelInfoSchema.parse(model));
        }
      }
      return results;
    },
  };
}
