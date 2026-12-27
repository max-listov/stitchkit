import { expect, test } from 'bun:test';
import { appDeclaration } from '@app/config/declaration';
import { repositoryContract } from '@app/shared';
import { createCliInvoker } from 'stitchkit/cli';
import { createHandler, implement } from 'stitchkit/server';
import { checkToolSurface } from 'stitchkit/testing';
import { createToolInvoker } from 'stitchkit/tools';

const SAMPLE_REPOSITORY_SNAPSHOT = {
  fullName: 'example/repository',
  description: 'Sample cached repository snapshot for offline checks',
  htmlUrl: 'https://github.com/example/repository',
  language: 'TypeScript',
  visibility: 'PUBLIC' as const,
  stars: 1,
  forks: 0,
  openIssues: 0,
  commitCount: 1,
  latestCommit: {
    sha: '0000000000000000000000000000000000000001',
    message: 'Initial commit',
    committedAt: '2026-01-01T00:00:00.000Z',
  },
  cache: {
    state: 'fresh' as const,
    fetchedAt: '2026-01-01T00:00:00.000Z',
    expiresAt: '2026-01-01T01:00:00.000Z',
  },
};

/** The contract answered from memory: GitHub and the database are not under test. */
const services = [
  implement(repositoryContract, {
    read: () => SAMPLE_REPOSITORY_SNAPSHOT,
    refresh: () => SAMPLE_REPOSITORY_SNAPSHOT,
  }),
];

test('HTTP, an agent and the CLI read the repository alike', async () => {
  const report = await checkToolSurface({
    services,
    transportParity: {
      http: {
        handler: createHandler({ groups: [{ pathPrefix: '/api', services }] }),
        pathPrefix: '/api',
      },
      agent: {
        invoker: createToolInvoker(services, {
          transport: 'AGENT',
          access: { open: 'local-operator' },
          toolSurface: true,
        }),
      },
      cli: {
        invoker: await createCliInvoker({
          name: appDeclaration.identity.slug,
          services,
          access: { open: 'local-operator' },
        }),
      },
      cases: [{ service: 'repository', action: 'read', expect: 'ok' }],
    },
  });
  expect(report.checks.transportParity.status).toBe('pass');
});
