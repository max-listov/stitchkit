import { createContractFactory } from 'stitchkit';
import { RepositorySnapshotSchema } from '../schemas/repository';

export type AppScope = 'public';

const { defineContract } = createContractFactory<AppScope>();

export const repositoryContract = defineContract(
  { prefix: 'repository', scope: 'public' },
  {
    read: {
      method: 'GET',
      path: '/',
      desc: 'Read the server-cached repository snapshot',
      output: RepositorySnapshotSchema,
      expose: ['HTTP', 'MCP', 'AGENT', 'CLI'],
      tool: { name: 'repository_read' },
    },
    refresh: {
      method: 'POST',
      path: '/refresh',
      desc: 'Refresh the repository snapshot from GitHub',
      effect: 'write',
      output: RepositorySnapshotSchema,
      expose: ['HTTP', 'MCP', 'AGENT', 'CLI'],
      tool: { name: 'repository_refresh' },
    },
  },
);
