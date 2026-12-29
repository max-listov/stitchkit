#!/usr/bin/env bun
/** Builds `@app/sdk` as one archive in `dist/sdk` and proves it in an empty project. */
import { join, resolve } from 'node:path';
import { buildClientPackage } from 'stitchkit/files/packaging';
import { z } from 'zod';
import packageJson from '../../../package.json';
import { identity } from '../src/identity';

const shared = resolve(import.meta.dir, '..');
const root = resolve(shared, '../..');

const installed = async (name: string) =>
  z
    .object({ version: z.string(), engines: z.record(z.string(), z.string()).optional() })
    .parse(await Bun.file(Bun.resolveSync(`${name}/package.json`, shared)).json());
const [stitchkit, zod] = await Promise.all([installed('stitchkit'), installed('zod')]);

const { tarball, sha256, bytes } = await buildClientPackage({
  name: '@app/sdk',
  // The service and its SDK are one contract, so they have one version.
  version: packageJson.version,
  entries: {
    '.': join(shared, 'src/sdk.ts'),
    // The schemas alone, also for a page in a browser.
    './contract': join(shared, 'src/contract.ts'),
  },
  tsconfig: join(shared, 'tsconfig.json'),
  // The versions it is proven with, and newer ones.
  peerDependencies: {
    stitchkit: `>=${stitchkit.version} <1.0.0`,
    zod: `^${zod.version}`,
  },
  // The service, its database and native code stay at home.
  forbiddenModules: [
    '@app/core',
    'packages/core/',
    'packages/shared/src/owner-contract',
    'stitchkit/tools',
    '@modelcontextprotocol/server',
    'bun:sqlite',
    'bun:ffi',
    'node:sqlite',
    'node:child_process',
  ],
  // Of `project.json` the client needs the name.
  replaceModules: {
    [join(root, 'project.json')]: JSON.stringify({
      identity: { slug: identity.slug, name: identity.name },
    }),
  },
  manifest: {
    description: `Typed client of ${identity.name} on the same machine.`,
    ...(stitchkit.engines && { engines: stitchkit.engines }),
  },
  files: { 'README.md': join(shared, 'README.md') },
  proof: {
    browserEntries: ['./contract'],
    typecheck: [join(shared, 'scripts/sdk-consumer-probe.ts')],
    exports: {
      '.': ['createAppClient', 'serviceContract'],
      './contract': ['serviceContract'],
    },
  },
  outDir: join(root, 'dist/sdk'),
});
console.log(JSON.stringify({ tarball, sha256, bytes }, null, 2));
