/**
 * Real-browser HTTP/1.1 regression for `createHttpClient` / `createClient`:
 * proves idempotent POST retries (JSON and FormData) deliver concrete bytes
 * without streaming / `net::ERR_ALPN_NEGOTIATION_FAILED` and that non-retriable
 * POST calls skip Ky's `Request.clone()` so Playwright `request.postData()` stays readable.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

type BrowserTarget = 'chromium' | 'webkit';
type BrowserChoice = BrowserTarget | 'all';

interface PlaywrightRequestLike {
  url(): string;
  postData(): string | null;
  failure(): { errorText?: string } | null;
}

interface PlaywrightPageLike {
  on(
    event: 'request' | 'requestfailed',
    listener: (request: PlaywrightRequestLike) => void,
  ): void;
  on(event: 'pageerror', listener: (error: Error) => void): void;
  goto(url: string): Promise<unknown>;
  evaluate(expression: string): Promise<unknown>;
}

interface PlaywrightBrowserLike {
  newPage(): Promise<PlaywrightPageLike>;
  close(): Promise<void>;
}

interface PlaywrightLauncherLike {
  launch(): Promise<PlaywrightBrowserLike>;
}

interface SmokeOptions {
  readonly starterDir: string;
  readonly stitchkitEntry: string;
  readonly contractEntry: string;
  readonly zodEntry: string;
  readonly browsers: readonly BrowserTarget[];
}

const coreRoot = resolve(import.meta.dir, '..');

function parseArgs(argv: readonly string[]): SmokeOptions {
  let explicitStarterDir: string | undefined;
  let explicitEntry: string | undefined;
  let browserChoice: BrowserChoice = 'all';

  for (const arg of argv) {
    if (arg.startsWith('--starter-dir=')) {
      explicitStarterDir = resolve(arg.slice('--starter-dir='.length));
    } else if (arg.startsWith('--stitchkit-entry=')) {
      explicitEntry = resolve(arg.slice('--stitchkit-entry='.length));
    } else if (arg.startsWith('--browser=')) {
      const value = arg.slice('--browser='.length);
      if (value !== 'chromium' && value !== 'webkit' && value !== 'all') {
        throw new Error(
          `Unsupported --browser value "${value}" (expected chromium, webkit, all)`,
        );
      }
      browserChoice = value;
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }

  const starterDir = explicitStarterDir ?? resolve(coreRoot, '../create-stitchkit/template');
  const stitchkitEntry =
    explicitEntry ??
    (explicitStarterDir !== undefined
      ? join(starterDir, 'node_modules/stitchkit/dist/entrypoints/http.js')
      : join(coreRoot, 'dist/entrypoints/http.js'));
  const ext = stitchkitEntry.endsWith('.ts') ? '.ts' : '.js';
  const contractEntry = join(dirname(stitchkitEntry), `contract${ext}`);
  const req = createRequire(join(starterDir, 'package.json'));
  const zodEntry = req.resolve('zod');
  const browsers: readonly BrowserTarget[] =
    browserChoice === 'all' ? ['chromium', 'webkit'] : [browserChoice];
  return { starterDir, stitchkitEntry, contractEntry, zodEntry, browsers };
}

function isLauncher(value: unknown): value is PlaywrightLauncherLike {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof Reflect.get(value, 'launch') === 'function'
  );
}

async function loadBrowserLauncher(
  starterDir: string,
  name: BrowserTarget,
): Promise<PlaywrightLauncherLike> {
  const req = createRequire(join(starterDir, 'package.json'));
  const modulePath = req.resolve('@playwright/test');
  const loaded: unknown = await import(pathToFileURL(modulePath).href);
  if (typeof loaded !== 'object' || loaded === null) {
    throw new Error(`Could not load @playwright/test from ${modulePath}`);
  }
  const launcher = Reflect.get(loaded, name);
  if (!isLauncher(launcher)) {
    throw new Error(`@playwright/test from ${modulePath} does not export ${name}.launch()`);
  }
  return launcher;
}

async function buildBrowserBundle(options: SmokeOptions, workDir: string): Promise<string> {
  const entryPath = join(workDir, 'probe-entry.ts');
  writeFileSync(
    entryPath,
    `
import { createClient, createHttpClient } from ${JSON.stringify(options.stitchkitEntry)};
import { defineContract } from ${JSON.stringify(options.contractEntry)};
import { z } from ${JSON.stringify(options.zodEntry)};

const contract = defineContract(
  { prefix: 'api' },
  {
    writeOnce: {
      method: 'POST',
      path: '/echo/typed-once',
      desc: 'Non-idempotent write',
      input: z.object({ a: z.number() }),
      output: z.object({ body: z.string(), contentLength: z.string().nullable() }),
    },
    pushSafe: {
      method: 'POST',
      path: '/echo/typed-retry',
      desc: 'Idempotent write',
      idempotent: true,
      input: z.object({ a: z.number() }),
      output: z.object({ body: z.string(), contentLength: z.string().nullable() }),
    },
  },
);

function flakyFetch() {
  let calls = 0;
  const transport = (input: RequestInfo | URL, init?: RequestInit) => {
    calls += 1;
    if (calls === 1) return Promise.reject(new TypeError('Failed to fetch'));
    return fetch(input, init);
  };
  return { transport, calls: () => calls };
}

const runner = async () => {
  const jsonFlaky = flakyFetch();
  const jsonHttp = createHttpClient({
    baseUrl: location.origin + '/api',
    credentials: 'omit',
    fetch: jsonFlaky.transport,
  });
  const jsonRetry = await jsonHttp.post('/echo/json-retry', { a: 1 }, { idempotent: true });

  const formFlaky = flakyFetch();
  const formHttp = createHttpClient({
    baseUrl: location.origin + '/api',
    credentials: 'omit',
    fetch: formFlaky.transport,
  });
  const fd = new FormData();
  fd.append('name', 'sync-batch');
  fd.append('file', new Blob(['hello-browser-retry'], { type: 'text/plain' }), 'batch.txt');
  const formRetry = await formHttp.post('/upload', fd, { idempotent: true });

  const plainHttp = createHttpClient({
    baseUrl: location.origin + '/api',
    credentials: 'omit',
  });
  const plainPost = await plainHttp.post('/echo/plain-post', { a: 2 });

  const typedPlain = createClient(
    contract,
    createHttpClient({ baseUrl: location.origin, credentials: 'omit' }),
  );
  const typedOnce = await typedPlain.writeOnce({ a: 3 });

  const typedFlaky = flakyFetch();
  const typedRetry = createClient(
    contract,
    createHttpClient({
      baseUrl: location.origin,
      credentials: 'omit',
      fetch: typedFlaky.transport,
    }),
  );
  const typedPush = await typedRetry.pushSafe({ a: 4 });

  return {
    jsonCalls: jsonFlaky.calls(),
    jsonRetry,
    formCalls: formFlaky.calls(),
    formRetry,
    plainPost,
    typedOnce,
    typedCalls: typedFlaky.calls(),
    typedPush,
  };
};

Reflect.set(globalThis, '__runHttpRetrySmoke', runner);
`,
  );

  const built = await Bun.build({
    entrypoints: [entryPath],
    target: 'browser',
    format: 'iife',
  });
  if (!built.success) {
    throw new Error(
      `browser-http-retry-smoke bundle failed:\n${built.logs.map(String).join('\n')}`,
    );
  }
  const output = built.outputs[0];
  if (!output) throw new Error('browser-http-retry-smoke produced no output bundle');
  return output.text();
}

function recordString(value: unknown, key: string): unknown {
  if (typeof value !== 'object' || value === null) return undefined;
  return Reflect.get(value, key);
}

async function runInBrowser(
  options: SmokeOptions,
  browserName: BrowserTarget,
  origin: string,
  setActiveBrowser: (browser: PlaywrightBrowserLike | undefined) => void,
): Promise<void> {
  const launcher = await loadBrowserLauncher(options.starterDir, browserName);
  const browser = await launcher.launch();
  setActiveBrowser(browser);
  try {
    const page = await browser.newPage();
    const failed: Array<{ url: string; error: string }> = [];
    const pageErrors: string[] = [];
    const postDataByPath = new Map<string, string | null>();
    page.on('requestfailed', (request) => {
      failed.push({
        url: request.url(),
        error: request.failure()?.errorText ?? 'unknown',
      });
    });
    page.on('pageerror', (error) => {
      pageErrors.push(error.message);
    });
    page.on('request', (request) => {
      const path = new URL(request.url()).pathname;
      if (path.startsWith('/api/')) postDataByPath.set(path, request.postData());
    });

    await page.goto(`${origin}/`);
    let result: unknown;
    try {
      result = await page.evaluate('globalThis.__runHttpRetrySmoke()');
    } catch (error) {
      if (failed.length > 0 || pageErrors.length > 0) {
        console.error(
          `[browser-http-retry-smoke] ${browserName} diagnostics:`,
          JSON.stringify({ failed, pageErrors }),
        );
      }
      throw error;
    }

    assert.deepEqual(
      pageErrors,
      [],
      `${browserName}: unexpected pageerror events: ${JSON.stringify(pageErrors)}`,
    );
    assert.deepEqual(
      failed,
      [],
      `${browserName}: unexpected requestfailed events: ${JSON.stringify(failed)}`,
    );
    assert.equal(recordString(result, 'jsonCalls'), 2, `${browserName}: jsonCalls`);
    assert.deepEqual(recordString(result, 'jsonRetry'), {
      body: '{"a":1}',
      contentLength: '7',
    });
    assert.equal(recordString(result, 'formCalls'), 2, `${browserName}: formCalls`);
    assert.deepEqual(recordString(result, 'formRetry'), {
      name: 'sync-batch',
      fileText: 'hello-browser-retry',
    });
    assert.deepEqual(recordString(result, 'plainPost'), {
      body: '{"a":2}',
      contentLength: '7',
    });
    assert.deepEqual(recordString(result, 'typedOnce'), {
      body: '{"a":3}',
      contentLength: '7',
    });
    assert.equal(recordString(result, 'typedCalls'), 2, `${browserName}: typedCalls`);
    assert.deepEqual(recordString(result, 'typedPush'), {
      body: '{"a":4}',
      contentLength: '7',
    });

    assert.equal(
      postDataByPath.get('/api/echo/json-retry'),
      '{"a":1}',
      `${browserName}: retried JSON POST must keep visible request.postData()`,
    );
    assert.equal(
      postDataByPath.get('/api/echo/plain-post'),
      '{"a":2}',
      `${browserName}: non-retriable POST must not clone request so request.postData() stays visible`,
    );
    assert.equal(
      postDataByPath.get('/api/echo/typed-once'),
      '{"a":3}',
      `${browserName}: non-idempotent typed POST must keep visible request.postData()`,
    );
    assert.equal(
      postDataByPath.get('/api/echo/typed-retry'),
      '{"a":4}',
      `${browserName}: retried idempotent typed POST must keep visible request.postData()`,
    );
    console.log(`Browser HTTP/1.1 retry + zero-clone smoke (${browserName}): OK`);
  } finally {
    setActiveBrowser(undefined);
    await browser.close();
  }
}

async function main(): Promise<void> {
  const options = parseArgs(Bun.argv.slice(2));
  const workDir = mkdtempSync(join(tmpdir(), 'sk-browser-http-retry-'));
  let server: ReturnType<typeof Bun.serve> | undefined;
  let activeBrowser: PlaywrightBrowserLike | undefined;
  const cleanup = async (): Promise<void> => {
    const browserToClose = activeBrowser;
    activeBrowser = undefined;
    await browserToClose?.close().catch(() => undefined);
    await server?.stop(true);
    server = undefined;
    rmSync(workDir, { recursive: true, force: true });
  };
  const onSignal = (): void => {
    void cleanup().finally(() => process.exit(1));
  };
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);

  try {
    const bundleJs = await buildBrowserBundle(options, workDir);
    server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      async fetch(request) {
        const url = new URL(request.url);
        if (url.pathname === '/') {
          return new Response('<!doctype html><script src="/app.js"></script>', {
            headers: { 'content-type': 'text/html' },
          });
        }
        if (url.pathname === '/app.js') {
          return new Response(bundleJs, {
            headers: { 'content-type': 'application/javascript' },
          });
        }
        if (url.pathname.startsWith('/api/echo/')) {
          return Response.json({
            body: await request.text(),
            contentLength: request.headers.get('content-length'),
          });
        }
        if (url.pathname === '/api/upload') {
          const contentType = request.headers.get('content-type') ?? '';
          const raw = await request.arrayBuffer();
          const form = await new Response(raw, {
            headers: { 'content-type': contentType },
          }).formData();
          const file = form.get('file');
          return Response.json({
            name: form.get('name'),
            fileText: file instanceof Blob ? await file.text() : null,
          });
        }
        return new Response('not found', { status: 404 });
      },
    });
    const origin = `http://127.0.0.1:${server.port}`;
    for (const browserName of options.browsers) {
      await runInBrowser(options, browserName, origin, (browser) => {
        activeBrowser = browser;
      });
    }
  } finally {
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
    await cleanup();
  }
}

await main();
