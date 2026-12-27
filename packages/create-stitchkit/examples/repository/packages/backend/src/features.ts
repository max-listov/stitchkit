import { repositoryRealtimeContract } from '@app/shared';
import { bindRealtimeServer } from 'stitchkit/server';
import type { Feature, FeatureContext } from './lib/feature';
import { createRepositoryService } from './transport/repository-service';

/** The one feature of this example: a GitHub repository, cached in PostgreSQL. */
export async function openFeatures({ socket }: FeatureContext): Promise<Feature[]> {
  // Its own event carries the snapshot itself, for a page that keeps a query cache.
  // A watched read (`lib/feature.ts`) is the shorter way when a page only shows it.
  const realtime = bindRealtimeServer(repositoryRealtimeContract, socket);
  return [
    {
      service: createRepositoryService((snapshot) =>
        realtime.emit('repository:refreshed', snapshot),
      ),
      reads: ['read'],
    },
  ];
}
