import { z } from 'zod';
import {
  type FetchLike,
  newestSatisfying,
  publishedManifests,
  type ReleaseTreeReader,
  readFromWorkingTree,
  readStarterResolution,
} from './starter-lockfile';

const AGENT_MANIFEST = 'packages/create-stitchkit/templates/agent/package.json';
const AgentManifestSchema = z.object({
  catalog: z.object({ 'stitchkit-tui': z.string().min(1) }),
});
const PublishedTuiSchema = z.object({
  peerDependencies: z.object({ stitchkit: z.string().min(1) }),
});

/**
 * The terminal package the agent template installs has to accept the framework it installs beside.
 *
 * `stitchkit-tui` takes `stitchkit` as a peer of one pre-1.0 minor. The range of the template lives
 * in a second manifest that nothing moved: a project generated on 0.150 got a terminal package made
 * for 0.148, and `bun install` said nothing about it.
 */
export async function assertAgentTuiAcceptsTheFramework(
  root: string,
  fetchImplementation: FetchLike = fetch,
  read: ReleaseTreeReader = readFromWorkingTree(root),
): Promise<void> {
  const manifest = AgentManifestSchema.parse(JSON.parse(await read(AGENT_MANIFEST)));
  const range = manifest.catalog['stitchkit-tui'];
  const { locked: framework } = await readStarterResolution(root, read);
  const published = await publishedManifests('stitchkit-tui', fetchImplementation);
  const newest = newestSatisfying(range, Object.keys(published));
  const fix = 'Run `bun run update:starter` and commit the manifest.';
  if (newest === null)
    throw new Error(
      `The agent template asks for stitchkit-tui "${range}", and npm publishes nothing that satisfies it. ${fix}`,
    );
  const { peerDependencies } = PublishedTuiSchema.parse(published[newest]);
  if (!Bun.semver.satisfies(framework, peerDependencies.stitchkit))
    throw new Error(
      `The agent template asks for stitchkit-tui "${range}", which installs ${newest}. It accepts stitchkit "${peerDependencies.stitchkit}", and the starter installs ${framework}. ${fix}`,
    );
}
