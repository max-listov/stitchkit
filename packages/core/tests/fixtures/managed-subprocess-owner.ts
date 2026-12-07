import { writeFileSync } from 'node:fs';
import { access } from 'node:fs/promises';
import { join } from 'node:path';
import { createApplication } from '../../src/entrypoints/application';
import { managedSubprocessResource } from '../../src/entrypoints/process';

const root = process.argv[2];
if (!root) {
  console.error('usage: managed-subprocess-owner.ts <temp-dir>');
  process.exit(2);
}

const childScript = `
const { spawn } = require('node:child_process');
const { writeFileSync } = require('node:fs');
const { join } = require('node:path');
const dir = process.argv[1];
const grandchild = spawn(process.execPath, ['-e', 'setInterval(() => {}, 60000)'], { stdio: 'ignore' });
writeFileSync(join(dir, 'target.pid'), String(process.pid));
writeFileSync(join(dir, 'grandchild.pid'), String(grandchild.pid));
writeFileSync(join(dir, 'child-ready'), '1');
setInterval(() => {}, 60000);
`;

const worker = managedSubprocessResource({
  id: 'sidecar',
  command: {
    executable: process.execPath,
    args: ['-e', childScript, root],
    envPolicy: 'ambient',
  },
  readiness: {
    timeoutMs: 10_000,
    intervalMs: 25,
    probe: async () => {
      try {
        await access(join(root, 'child-ready'));
        return true;
      } catch {
        return false;
      }
    },
  },
});

const app = createApplication({
  id: 'owner-loss-app',
  resources: [worker],
});

await app.start();
writeFileSync(join(root, 'owner-ready'), '1');
setInterval(() => undefined, 60_000);
