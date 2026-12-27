import type { Feature, FeatureContext } from './lib/feature';

/**
 * The features of the product. Add one here, and it answers over HTTP, in OpenAPI,
 * as an MCP and agent tool, in the CLI and, where it is watched, over the socket.
 *
 * `docs/ADDING_A_FEATURE.md` builds the first one.
 */
export async function openFeatures(_context: FeatureContext): Promise<Feature[]> {
  const features: Feature[] = [];
  return features;
}
