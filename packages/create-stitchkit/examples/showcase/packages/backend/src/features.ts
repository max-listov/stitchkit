import { openBoard } from './lib/board';
import type { Feature, FeatureContext } from './lib/feature';

/** The one feature of the showcase: notes that every open tab sees at once. */
export async function openFeatures(_context: FeatureContext): Promise<Feature[]> {
  return [openBoard()];
}
