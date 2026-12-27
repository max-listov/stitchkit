import { existsSync } from 'node:fs';
import { readdir, rm, symlink } from 'node:fs/promises';
import { resolve } from 'node:path';
import { clearStaleStore } from './starter-store';

const repositoryRoot = resolve(import.meta.dir, '..');
const templateRoot = resolve(repositoryRoot, 'packages/create-stitchkit/template');
const agentTemplateRoot = resolve(
  repositoryRoot,
  'packages/create-stitchkit/templates/agent',
);
const telegramBotTemplateRoot = resolve(
  repositoryRoot,
  'packages/create-stitchkit/templates/telegram-bot',
);
const localServiceTemplateRoot = resolve(
  repositoryRoot,
  'packages/create-stitchkit/templates/local-service',
);
const siteTemplateRoot = resolve(
  repositoryRoot,
  'packages/create-stitchkit/templates/site',
);

async function run(command: string[], cwd: string, env = Bun.env): Promise<void> {
  const child = Bun.spawn(command, {
    cwd,
    env,
    stdin: 'inherit',
    stdout: 'inherit',
    stderr: 'inherit',
  });
  const exitCode = await child.exited;
  if (exitCode !== 0) {
    throw new Error(`${command.join(' ')} failed with exit code ${exitCode}`);
  }
}

async function installFrozen(root: string): Promise<void> {
  const stale = await clearStaleStore(root);
  if (stale.length > 0) {
    console.log(
      `prepare-starter: ${root} held ${stale.length} installed package(s) its bun.lock no longer names; reinstalling from the lockfile`,
    );
  }
  await run(['bun', 'install', '--frozen-lockfile'], root);
}

await installFrozen(templateRoot);
// The checked-in template is the development workspace (ADR 0066), while a
// generated project must keep the published catalog target. Link only this
// workspace's installed package to the core tree after the frozen install; the
// symlink lives in ignored node_modules and is never copied by the scaffolder.
const localCore = resolve(repositoryRoot, 'packages/core');
const templateCoreLinks = [resolve(templateRoot, 'node_modules/stitchkit')];
for (const workspace of await readdir(resolve(templateRoot, 'packages'), {
  withFileTypes: true,
})) {
  if (workspace.isDirectory()) {
    templateCoreLinks.push(
      resolve(templateRoot, 'packages', workspace.name, 'node_modules/stitchkit'),
    );
  }
}
for (const templateCore of templateCoreLinks) {
  if (!existsSync(templateCore)) continue;
  await rm(templateCore, { force: true, recursive: true });
  await symlink(localCore, templateCore, 'dir');
}
await installFrozen(agentTemplateRoot);
await installFrozen(telegramBotTemplateRoot);
await installFrozen(localServiceTemplateRoot);
await installFrozen(siteTemplateRoot);
