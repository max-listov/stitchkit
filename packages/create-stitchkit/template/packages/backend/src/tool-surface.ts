import { join } from 'node:path';
import { appDeclaration, appVersion } from '@app/config/declaration';
import type { ToolSurfaceCheckConfig } from 'stitchkit/testing';
import type { Feature } from './lib/feature';

export const TOOL_SURFACE_BASELINE_PATH = join(
  import.meta.dirname,
  'tool-surface.baseline.json',
);

/** What the surface of these features is held to (`assertToolSurface`). */
export function toolSurfaceConfig(features: readonly Feature[]): ToolSurfaceCheckConfig {
  const services = features.map(({ service }) => service);
  return {
    services,
    getReads: {
      registry: {
        reads: features.flatMap(({ service, reads }) =>
          reads.map((action) => `${service.prefix}.${action}`),
        ),
        debts: {},
      },
    },
    cliCallable: {
      config: {
        name: appDeclaration.identity.slug,
        version: appVersion,
        services,
        access: { open: 'local-operator' },
      },
    },
    noRefs: true,
    outputJsonSchema: true,
    operationEffects: true,
    deadReferences: {
      includeDescriptions: true,
    },
    schemaRatchet: {
      baseline: { path: TOOL_SURFACE_BASELINE_PATH },
      updateCommand: 'bun run surface:ratchet',
    },
  };
}
