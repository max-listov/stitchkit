import type { AiProvider } from './capabilities';
import { AiGatewayError } from './errors';
import { type ProviderRegistry, providerSupportsCapability } from './registry';
import { mergeExtraRecords, parseTaskId } from './router-helpers';
import type { AiTaskRouteOverride, ResolvedAiTaskRoute } from './router-types';
import {
  type AiCapability,
  type AiRouteSource,
  type AiRoutingConfig,
  type AiTaskId,
  type AiTaskRoute,
  AiTaskRouteSchema,
} from './schemas';

/** Resolve a task route (`override -> task -> capability default`) and verify provider + capability fail-closed. */
export function resolveRouteTarget(
  routing: AiRoutingConfig,
  registry: ProviderRegistry,
  rawTask: AiTaskId,
  capability: AiCapability,
  override?: AiTaskRouteOverride,
): { readonly resolved: ResolvedAiTaskRoute; readonly provider: AiProvider } {
  const task = parseTaskId(rawTask);
  const taskRoute = routing.tasks?.[task];
  const defaultRoute = routing.defaults?.[capability];
  const base:
    | { readonly route: AiTaskRoute; readonly source: 'task' | 'default' }
    | undefined =
    taskRoute !== undefined
      ? { route: taskRoute, source: 'task' }
      : defaultRoute !== undefined
        ? { route: defaultRoute, source: 'default' }
        : undefined;

  let candidate: unknown;
  let source: Exclude<AiRouteSource, 'unresolved'>;

  if (override !== undefined) {
    const switchesTarget =
      (override.provider !== undefined && override.provider !== base?.route.provider) ||
      (override.model !== undefined && override.model !== base?.route.model);
    const providerId = override.provider ?? base?.route.provider;
    const modelId = override.model ?? base?.route.model;
    if (providerId === undefined || modelId === undefined) {
      throw new AiGatewayError(
        `No AI route configured for task "${task}" (${capability})`,
        { code: 'ROUTE_NOT_FOUND', task, capability },
      );
    }
    const params = switchesTarget
      ? override.params
      : mergeExtraRecords(base?.route.params, override.params);
    candidate = {
      provider: providerId,
      model: modelId,
      ...(params !== undefined && { params }),
    };
    source = 'override';
  } else if (base !== undefined) {
    candidate = base.route;
    source = base.source;
  } else {
    throw new AiGatewayError(
      `No AI route configured for task "${task}" (${capability})`,
      { code: 'ROUTE_NOT_FOUND', task, capability },
    );
  }

  const parsedRoute = AiTaskRouteSchema.safeParse(candidate);
  if (!parsedRoute.success) {
    const details = parsedRoute.error.issues
      .map((issue) => `${issue.path.join('.') || '(route)'}: ${issue.message}`)
      .join('; ');
    throw new AiGatewayError(
      `Invalid route for task "${task}" (${capability}): ${details}`,
      { code: 'INVALID_ROUTE_CONFIG', task, capability, cause: parsedRoute.error },
    );
  }

  const provider = registry.get(parsedRoute.data.provider);
  if (provider === undefined) {
    throw new AiGatewayError(
      `AI provider "${parsedRoute.data.provider}" for task "${task}" (${capability}) is not registered`,
      {
        code: 'PROVIDER_NOT_FOUND',
        task,
        capability,
        provider: parsedRoute.data.provider,
        model: parsedRoute.data.model,
      },
    );
  }

  if (!providerSupportsCapability(provider, capability)) {
    throw new AiGatewayError(
      `AI provider "${provider.id}" does not support capability "${capability}" requested by task "${task}"`,
      {
        code: 'CAPABILITY_NOT_SUPPORTED',
        task,
        capability,
        provider: provider.id,
        model: parsedRoute.data.model,
      },
    );
  }

  return {
    provider,
    resolved: {
      task,
      capability,
      provider: provider.id,
      model: parsedRoute.data.model,
      params: parsedRoute.data.params ?? {},
      source,
    },
  };
}
