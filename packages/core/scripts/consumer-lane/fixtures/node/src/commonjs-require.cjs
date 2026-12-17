// A CommonJS loader resolves the entrypoints through their `default` condition:
// Next.js loads `next.config.ts` this way under Node, and a config loads the
// monorepo's root `.env` with `loadEnvForBundler`.
const assert = require('node:assert/strict');
const { mkdtempSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { defineEnv } = require('stitchkit/env');
const { loadEnvForBundler, readEnvFile } = require('stitchkit/env/file');
const { z } = require('zod');

const dir = mkdtempSync(join(tmpdir(), 'stitchkit-commonjs-'));
try {
  for (const name of ['NEXT_PUBLIC_API', 'SESSION_SECRET', 'PROVIDER_KEY'])
    delete process.env[name];
  const path = join(dir, '.env');
  writeFileSync(
    path,
    'NEXT_PUBLIC_API=https://api.example\nSESSION_SECRET=from-file\nPROVIDER_KEY=undeclared\n',
  );
  const site = defineEnv(
    { NEXT_PUBLIC_API: z.url(), SESSION_SECRET: z.string() },
    { clientPrefix: 'NEXT_PUBLIC_' },
  );
  const { env, define } = loadEnvForBundler(site, {
    file: readEnvFile(path, { required: true }),
  });
  assert.equal(env.SESSION_SECRET, 'from-file');
  assert.deepEqual(JSON.parse(define['process.env.STITCHKIT_BROWSER_ENV']), {
    NEXT_PUBLIC_API: 'https://api.example',
  });
  assert.equal(process.env.SESSION_SECRET, 'from-file');
  assert.equal(process.env.PROVIDER_KEY, undefined);
  assert.equal(typeof require('stitchkit').defineContract, 'function');
} finally {
  rmSync(dir, { recursive: true, force: true });
}
console.log('packed CommonJS require: ok');
