import { afterEach, describe, expect, test } from 'bun:test';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { createHttpClient } from '../src/entrypoints';
import {
  createCli,
  createCliProfileStore,
  defineLocalKeyInitCommand,
} from '../src/entrypoints/cli';
import {
  createLocalConsentKeyIssuance as createNodeLocalConsentKeyIssuance,
  createLocalControlGuard as createNodeLocalControlGuard,
  createLocalControlJournal as createNodeLocalControlJournal,
  extractReportedClient as extractNodeReportedClient,
} from '../src/entrypoints/node';
import {
  createHandler,
  createLocalConsentKeyIssuance,
  createLocalControlGuard,
  createLocalControlJournal,
  createServer,
  createUnixClientTransport,
  extractReportedClient,
  respondJson,
  sseRoute,
} from '../src/entrypoints/server';
import { shaped } from './support/narrow';

const tempDirs: string[] = [];
function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'sk-lctrl-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe('local control socket guard, call journal, reported client & peer-creds boundary', () => {
  test('enforces header limit, body limit, unsized/chunked refusal, body-less POST support, concurrency with live SSE, and server.shutdown()', async () => {
    const dir = makeTempDir();
    const socketPath = join(dir, 'ctrl.sock');
    const journalPath = join(dir, 'journal.jsonl');
    let routeHits = 0;
    let observedRequestIp: unknown = 'unset';

    const journal = createLocalControlJournal({ path: journalPath, maxFileBytes: 800 });
    const guard = createLocalControlGuard({
      maxHeaderBytes: 512,
      maxBodyBytes: 64,
      maxConcurrentRequests: 2,
      reporter: { headerPrefix: 'x-app-' },
      journal,
    });

    const handle = createServer({
      unix: { path: socketPath, mode: 0o600 },
      services: [],
      wrapFetch: (next) =>
        guard.wrapFetch((req, server) => {
          observedRequestIp = server?.requestIP(req) ?? null;
          return next(req, server);
        }),
      rawRoutes: [
        {
          method: 'POST',
          path: '/v1/ping',
          handler: (req) => {
            routeHits += 1;
            return respondJson({
              ok: true,
              client: extractReportedClient(req, { headerPrefix: 'x-app-' }),
            });
          },
        },
        sseRoute({
          path: '/v1/events',
          source: async function* (_req, { signal }) {
            yield { event: 'ready', data: { ok: true } };
            await new Promise<void>((resolve) => {
              if (signal.aborted) resolve();
              else signal.addEventListener('abort', () => resolve(), { once: true });
            });
          },
        }),
      ],
    });

    const transport = createUnixClientTransport({ socketPath });
    try {
      // 1. Body-less POST from createUnixClientTransport succeeds (B2 check) & server.requestIP === null (Task 11)
      const http = createHttpClient({
        baseUrl: 'http://localhost',
        fetch: transport.fetch,
        retry: { limit: 0 },
        headers: {
          'x-app-client': 'cli\t-agent',
          'x-app-model': 'test-model',
          authorization: 'Bearer SUPER_SECRET_TOKEN',
        },
      });
      const ping = await http.post<{
        ok: boolean;
        client: { verified: false; client?: string };
      }>('/v1/ping?secretQuery=SHOULD_NOT_APPEAR');
      expect(ping.ok).toBe(true);
      expect(ping.client.verified).toBe(false);
      expect(ping.client.client).toBe('cli-agent');
      // Direct C0/DEL stripping and truncation check on extractReportedClient
      const sanitized = extractReportedClient(
        new Request('http://localhost/v1/ping', {
          headers: { 'x-app-client': '  cli\x07\x1f\x7f-agent-extra  ' },
        }),
        { headerPrefix: 'x-app-', maxFieldLength: 9 },
      );
      expect(sanitized).toEqual({ verified: false, client: 'cli-agent' });
      expect(observedRequestIp).toBeNull();
      expect(routeHits).toBe(1);

      // 2. Oversized header -> 431 HEADERS_TOO_LARGE, route not called
      const bigHeaderRes = await transport.fetch(
        new Request('http://localhost/v1/ping', {
          method: 'POST',
          headers: { 'x-pad': 'a'.repeat(700) },
        }),
      );
      expect(bigHeaderRes.status).toBe(431);
      expect(
        shaped(
          await bigHeaderRes.json(),
          z.looseObject({ error: z.looseObject({ code: z.string() }) }),
        ),
      ).toMatchObject({
        error: { code: 'HEADERS_TOO_LARGE' },
      });
      expect(routeHits).toBe(1);

      // 3. Oversized Content-Length -> 413 REQUEST_TOO_LARGE, route not called
      const bigBodyRes = await transport.fetch(
        new Request('http://localhost/v1/ping', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ data: 'x'.repeat(120) }),
        }),
      );
      expect(bigBodyRes.status).toBe(413);
      expect(await bigBodyRes.json()).toMatchObject({
        error: { code: 'REQUEST_TOO_LARGE' },
      });
      expect(routeHits).toBe(1);

      // 4. Transfer-Encoding and unsized streaming body -> 400 BAD_REQUEST, route not called
      const wrappedDirect = guard.wrapFetch(() => {
        routeHits += 1;
        return new Response('ok');
      });
      const teRes = await wrappedDirect(
        new Request('http://localhost/v1/ping', {
          method: 'POST',
          headers: { 'transfer-encoding': 'chunked' },
        }),
        undefined,
      );
      expect(teRes.status).toBe(400);
      const streamBody = new ReadableStream({
        start(c) {
          c.enqueue(new TextEncoder().encode('{}'));
          c.close();
        },
      });
      const unsizedRes = await wrappedDirect(
        new Request('http://localhost/v1/ping', { method: 'POST', body: streamBody }),
        undefined,
      );
      expect(unsizedRes.status).toBe(400);
      expect(routeHits).toBe(1);

      // 5. Open SSE streams hold concurrency slots; 3rd concurrent request gets 503 CONTROL_API_BUSY
      const sseTransport1 = createUnixClientTransport({
        socketPath,
        responseBodyMode: 'streaming',
      });
      const sseTransport2 = createUnixClientTransport({
        socketPath,
        responseBodyMode: 'streaming',
      });
      const sseAbort1 = new AbortController();
      const sseAbort2 = new AbortController();
      try {
        const res1 = await sseTransport1.fetch(
          new Request('http://localhost/v1/events', { signal: sseAbort1.signal }),
        );
        const res2 = await sseTransport2.fetch(
          new Request('http://localhost/v1/events', { signal: sseAbort2.signal }),
        );
        expect(res1.status).toBe(200);
        expect(res2.status).toBe(200);
        expect(guard.activeRequests()).toBe(2);

        const busyRes = await transport.fetch(
          new Request('http://localhost/v1/ping', { method: 'POST' }),
        );
        expect(busyRes.status).toBe(503);
        expect(await busyRes.json()).toMatchObject({
          error: { code: 'CONTROL_API_BUSY' },
        });
        expect(routeHits).toBe(1);

        // Clean server shutdown closes open SSE cleanly and releases slots
        const shutdownResult = await handle.shutdown({ gracePeriodMs: 2_000 });
        expect(shutdownResult.outcome).toBe('clean');
        sseAbort1.abort();
        sseAbort2.abort();
      } finally {
        await Promise.all([sseTransport1.close(), sseTransport2.close()]);
      }
      expect(guard.activeRequests()).toBe(0);

      // 6. Verify call journal permissions 0600, rotation to .1, reporter fields, and negative control (no secrets/query/body)
      await journal.flush();
      expect(statSync(journalPath).mode & 0o777).toBe(0o600);
      expect(existsSync(`${journalPath}.1`)).toBe(true);
      const combinedLogs =
        readFileSync(`${journalPath}.1`, 'utf8') + readFileSync(journalPath, 'utf8');
      expect(combinedLogs).toContain('"/v1/ping"');
      expect(combinedLogs).toContain('"cli-agent"');
      expect(combinedLogs).toContain('"test-model"');
      expect(combinedLogs).toContain('"HEADERS_TOO_LARGE"');
      expect(combinedLogs).toContain('"CONTROL_API_BUSY"');
      expect(combinedLogs).not.toContain('SUPER_SECRET_TOKEN');
      expect(combinedLogs).not.toContain('SHOULD_NOT_APPEAR');
      expect(combinedLogs).not.toContain('xxxxxxxxxx');
    } finally {
      await transport.close();
      await handle.shutdown({ gracePeriodMs: 1_000 }).catch(() => undefined);
    }
  });
});

describe('native-consent local key issuance and CLI command', () => {
  test('approve issues once with no-store, deny -> 403, timeout -> 408 non-retryable, concurrent/other route -> 409, allowsKeyManagement refused, journal leaks no key, CLI writes 0600 profile', async () => {
    const dir = makeTempDir();
    const socketPath = join(dir, 'consent.sock');
    const journalPath = join(dir, 'consent-journal.jsonl');
    const profileDir = join(dir, 'profiles');

    let nextDecision: 'approve' | 'deny' | 'hang' = 'approve';
    let releaseHang: (() => void) | undefined;
    let hangOpened: (() => void) | undefined;
    let consentCalls = 0;
    let issueCalls = 0;
    const seenConsentClients: Array<{ verified: boolean; client?: string }> = [];

    const journal = createLocalControlJournal({ path: journalPath });
    const guard = createLocalControlGuard({
      reporter: { headerPrefix: 'x-app-' },
      journal,
    });

    const issuance = createLocalConsentKeyIssuance({
      path: '/v1/init-key',
      consentTimeoutMs: 120,
      reporter: { headerPrefix: 'x-app-' },
      authorizeRequest: ({ request }) => ({
        callerCanManageKeys: request.scope !== 'no-manage',
        allowsKeyManagement: request.role === 'admin',
        summary: `Grant ${request.role}`,
      }),
      consent: async (question, { signal }) => {
        consentCalls += 1;
        seenConsentClients.push(question.client);
        if (nextDecision === 'hang') {
          hangOpened?.();
          await new Promise<void>((resolve) => {
            releaseHang = resolve;
            signal.addEventListener('abort', () => resolve(), { once: true });
          });
          // Even if consent resolves 'approve' after abort/timeout, server must never call issueKey
          return 'approve';
        }
        return nextDecision;
      },
      issueKey: ({ request }) => {
        issueCalls += 1;
        return { apiKey: `sk_live_secret_${issueCalls}`, role: request.role };
      },
    });

    const handle = createServer({
      unix: { path: socketPath, mode: 0o600 },
      services: [],
      wrapFetch: (next) => guard.wrapFetch(issuance.guardWhileConsentPending(next)),
      rawRoutes: [
        issuance.route,
        {
          method: 'GET',
          path: '/v1/other-control',
          handler: () => respondJson({ ok: true }),
        },
      ],
    });

    const transport = createUnixClientTransport({ socketPath });
    try {
      // 1. Negative control: role with allowsKeyManagement: true refused BEFORE consent even when consent would approve
      nextDecision = 'approve';
      const adminRes = await transport.fetch(
        new Request('http://localhost/v1/init-key', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ role: 'admin' }),
        }),
      );
      expect(adminRes.status).toBe(403);
      expect(await adminRes.json()).toMatchObject({
        error: { code: 'ROLE_NOT_ALLOWED' },
      });
      expect(consentCalls).toBe(0);
      expect(issueCalls).toBe(0);

      // 2. Caller without keys.manage -> 403 KEYS_MANAGE_REQUIRED before consent
      const noManageRes = await transport.fetch(
        new Request('http://localhost/v1/init-key', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ role: 'editor', scope: 'no-manage' }),
        }),
      );
      expect(noManageRes.status).toBe(403);
      expect(await noManageRes.json()).toMatchObject({
        error: { code: 'KEYS_MANAGE_REQUIRED' },
      });
      expect(consentCalls).toBe(0);

      // 3. Deny -> 403 INIT_DENIED, issueKey never called
      nextDecision = 'deny';
      const denyRes = await transport.fetch(
        new Request('http://localhost/v1/init-key', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ role: 'editor' }),
        }),
      );
      expect(denyRes.status).toBe(403);
      expect(await denyRes.json()).toMatchObject({ error: { code: 'INIT_DENIED' } });
      expect(issueCalls).toBe(0);

      // 4. Approve -> 200 with Cache-Control: no-store and issued key; key NOT leaked into call journal
      nextDecision = 'approve';
      const okRes = await transport.fetch(
        new Request('http://localhost/v1/init-key', {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-app-client': 'agent-1' },
          body: JSON.stringify({ role: 'editor' }),
        }),
      );
      expect(okRes.status).toBe(200);
      expect(okRes.headers.get('cache-control')).toBe('no-store');
      expect(await okRes.json()).toEqual({ apiKey: 'sk_live_secret_1', role: 'editor' });
      expect(issueCalls).toBe(1);

      // 5. While prompt is open: second POST and other guarded control route both receive 409 CONSENT_PENDING,
      // and when timeout fires, first returns 408 INIT_TIMEOUT (retryable: false) without calling issueKey
      nextDecision = 'hang';
      const opened = new Promise<void>((resolve) => {
        hangOpened = resolve;
      });
      const pendingCall = transport.fetch(
        new Request('http://localhost/v1/init-key', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ role: 'editor' }),
        }),
      );
      await opened;
      expect(issuance.isConsentPending()).toBe(true);

      const secondTransport = createUnixClientTransport({ socketPath });
      try {
        const secondInit = await secondTransport.fetch(
          new Request('http://localhost/v1/init-key', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ role: 'editor' }),
          }),
        );
        expect(secondInit.status).toBe(409);
        expect(await secondInit.json()).toMatchObject({
          error: { code: 'CONSENT_PENDING' },
        });

        const otherControl = await secondTransport.fetch(
          new Request('http://localhost/v1/other-control'),
        );
        expect(otherControl.status).toBe(409);
        expect(await otherControl.json()).toMatchObject({
          error: { code: 'CONSENT_PENDING' },
        });
      } finally {
        await secondTransport.close();
      }

      const timedOutRes = await pendingCall;
      expect(timedOutRes.status).toBe(408);
      expect(await timedOutRes.json()).toMatchObject({
        error: { code: 'INIT_TIMEOUT', retryable: false },
      });
      expect(issuance.isConsentPending()).toBe(false);
      expect(issueCalls).toBe(1);
      releaseHang?.();

      // 6. CLI command requests key over Unix socket and stores 0600 profile without printing secret to stdout
      nextDecision = 'approve';
      const profileStore = createCliProfileStore({
        directory: profileDir,
        schema: z.strictObject({ apiKey: z.string(), role: z.string() }),
      });
      const initCmd = defineLocalKeyInitCommand({
        name: 'init-key',
        input: z.object({ role: z.string(), profile: z.string().optional() }),
        socketPath,
        profileStore,
        profileName: ({ input }) => input.profile ?? 'local',
        buildRequest: ({ input }) => ({ role: input.role }),
        reporterHeaders: { 'x-app-client': 'my-cli' },
        extractProfile: (res) =>
          z.strictObject({ apiKey: z.string(), role: z.string() }).parse(res),
      });

      let cliStdout = '';
      let cliExit = -1;
      await createCli({
        name: 'app',
        version: '0.0.0',
        commands: [initCmd],
        argv: ['init-key', '--role', 'reader', '--profile', 'agent', '--json'],
        stdout: (s) => {
          cliStdout += s;
        },
        stderr: () => undefined,
        exit: (c) => {
          cliExit = c;
        },
      });
      expect(cliExit).toBe(0);
      expect(cliStdout).not.toContain('sk_live_secret_2');
      const out = shaped(
        JSON.parse(cliStdout.trim()),
        z.looseObject({ profile: z.string(), path: z.string() }),
      );
      expect(out.profile).toBe('agent');
      expect(statSync(out.path).mode & 0o777).toBe(0o600);
      expect(profileStore.read('agent')).toEqual({
        apiKey: 'sk_live_secret_2',
        role: 'reader',
      });
      // Both LocalConsentKeyConfig.reporter and LocalKeyInitCommandConfig.reporterHeaders flowed into consent.
      expect(seenConsentClients.some((c) => c.client === 'agent-1')).toBe(true);
      expect(seenConsentClients.at(-1)).toEqual({ verified: false, client: 'my-cli' });

      // Negative control: neither issued secret ever reached the call journal
      await journal.flush();
      const logContent = readFileSync(journalPath, 'utf8');
      expect(logContent).not.toContain('sk_live_secret_1');
      expect(logContent).not.toContain('sk_live_secret_2');
    } finally {
      await transport.close();
      await handle.shutdown({ gracePeriodMs: 1_000 }).catch(() => undefined);
    }
  });

  test('journal fails fast on symlink/FIFO via onError, guard honors custom now & locked stream body, and reporter honors explicit headers map', async () => {
    const dir = makeTempDir();

    // 1. ReportedClientOptions.headers overrides prefix lookup explicitly.
    const explicit = extractReportedClient(
      new Request('http://localhost/v1/ping', {
        headers: {
          'x-custom-client': 'desktop-cli',
          'x-custom-model': 'neon',
          'x-client-client': 'ignored-default',
        },
      }),
      { headers: { client: 'x-custom-client', model: 'x-custom-model' } },
    );
    expect(explicit).toEqual({ verified: false, client: 'desktop-cli', model: 'neon' });

    // 2. Journal rejects symlink and FIFO without hanging (O_NOFOLLOW | O_NONBLOCK) and notifies onError.
    const symlinkTarget = join(dir, 'outside.jsonl');
    const symlinkJournalPath = join(dir, 'sym.jsonl');
    symlinkSync(symlinkTarget, symlinkJournalPath);
    const symErrors: unknown[] = [];
    const symJournal = createLocalControlJournal({
      path: symlinkJournalPath,
      onError: (err) => symErrors.push(err),
    });
    await symJournal.append({
      at: '2026-12-04T00:00:00.000Z',
      method: 'GET',
      path: '/v1/sym',
      status: 200,
      durationMs: 1,
      client: { verified: false },
    });
    await symJournal.flush();
    expect(symErrors.length).toBeGreaterThanOrEqual(1);
    expect(existsSync(symlinkTarget)).toBe(false);

    const fifoJournalPath = join(dir, 'pipe.jsonl');
    const mkfifo = Bun.spawnSync(['mkfifo', fifoJournalPath]);
    expect(mkfifo.exitCode).toBe(0);
    const fifoErrors: unknown[] = [];
    const fifoJournal = createLocalControlJournal({
      path: fifoJournalPath,
      onError: (err) => fifoErrors.push(err),
    });
    await fifoJournal.append({
      at: '2026-12-04T00:00:00.000Z',
      method: 'GET',
      path: '/v1/fifo',
      status: 200,
      durationMs: 1,
      client: { verified: false },
    });
    await fifoJournal.flush();
    expect(fifoErrors.length).toBeGreaterThanOrEqual(1);

    // 3. Guard honors custom now() for durationMs and never leaks activeRequests() on a locked stream body.
    const journalPath = join(dir, 'clock-journal.jsonl');
    const journal = createLocalControlJournal({ path: journalPath });
    const ticks = [1_000, 1_042, 2_000, 2_005];
    const guard = createLocalControlGuard({
      journal,
      now: () => ticks.shift() ?? 9_999,
    });

    const okWrapped = guard.wrapFetch(() => respondJson({ ok: true }));
    const okRes = await okWrapped(new Request('http://localhost/v1/clock'), undefined);
    expect(okRes.status).toBe(200);
    await journal.flush();
    const firstEntry = shaped(
      JSON.parse(readFileSync(journalPath, 'utf8').trim()),
      z.looseObject({ durationMs: z.number() }),
    );
    expect(firstEntry.durationMs).toBe(42);

    const lockedStreamWrapped = guard.wrapFetch(() => {
      const stream = new ReadableStream({
        start(c) {
          c.enqueue(new TextEncoder().encode('data: hi\n\n'));
          c.close();
        },
      });
      // Lock the stream before returning so holdStreamSlot throws when calling getReader().
      stream.getReader();
      return new Response(stream, {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      });
    });
    await expect(
      lockedStreamWrapped(new Request('http://localhost/v1/locked-stream'), undefined),
    ).rejects.toThrow();
    expect(guard.activeRequests()).toBe(0);
    await journal.flush();
  });

  test('consent key issuance honors requestSchema & maxBodyBytes and CLI command honors path, description, defaultProfileName & timeoutMs', async () => {
    const dir = makeTempDir();
    const socketPath = join(dir, 'custom-consent.sock');
    const profileDir = join(dir, 'profiles');

    let hangConsent = false;
    let consentCalls = 0;
    const CustomSchema = z.strictObject({
      tenant: z.string().min(1),
      role: z.string().min(1),
    });

    const issuance = createLocalConsentKeyIssuance({
      path: '/v1/custom-consent',
      requestSchema: CustomSchema,
      maxBodyBytes: 64,
      consentTimeoutMs: 5_000,
      authorizeRequest: ({ request }) => ({
        callerCanManageKeys: true,
        allowsKeyManagement: false,
        summary: `Grant ${request.role} for ${request.tenant}`,
      }),
      consent: async (_q, { signal }) => {
        consentCalls += 1;
        if (hangConsent) {
          await new Promise<void>((resolve) => {
            signal.addEventListener('abort', () => resolve(), { once: true });
          });
          return 'deny';
        }
        return 'approve';
      },
      issueKey: ({ request }) => ({
        apiKey: `sk_tenant_${request.tenant}`,
        role: request.role,
      }),
    });

    const handle = createServer({
      unix: { path: socketPath, mode: 0o600 },
      services: [],
      rawRoutes: [issuance.route],
    });
    const transport = createUnixClientTransport({ socketPath });

    try {
      // 1. maxBodyBytes: 64 refuses oversized payload (valid schema, > 64 bytes) before consent.
      const tooBig = await transport.fetch(
        new Request('http://localhost/v1/custom-consent', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ tenant: 'a'.repeat(80), role: 'reader' }),
        }),
      );
      expect(tooBig.status).toBe(400);
      expect(consentCalls).toBe(0);

      // 2. requestSchema rejects payload missing required `tenant` with 400 before consent.
      const missingTenant = await transport.fetch(
        new Request('http://localhost/v1/custom-consent', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ role: 'reader' }),
        }),
      );
      expect(missingTenant.status).toBe(400);
      expect(consentCalls).toBe(0);

      // 3. CLI command honors description, path, defaultProfileName, and timeoutMs.
      const profileStore = createCliProfileStore({
        directory: profileDir,
        schema: z.strictObject({ apiKey: z.string(), role: z.string() }),
      });
      const cmd = defineLocalKeyInitCommand({
        name: 'mint-key',
        description: 'Mint scoped workstation key',
        input: z.object({ tenant: z.string(), role: z.string() }),
        socketPath,
        path: '/v1/custom-consent',
        defaultProfileName: 'workstation',
        timeoutMs: 80,
        profileStore,
        buildRequest: ({ input }) => ({ tenant: input.tenant, role: input.role }),
        extractProfile: (res) =>
          z.strictObject({ apiKey: z.string(), role: z.string() }).parse(res),
      });

      let helpOut = '';
      await createCli({
        name: 'app',
        version: '0.0.0',
        commands: [cmd],
        argv: ['mint-key', '--help'],
        stdout: (s) => {
          helpOut += s;
        },
        stderr: () => undefined,
        exit: () => undefined,
      });
      expect(helpOut).toContain('Mint scoped workstation key');

      let okOut = '';
      let okExit = -1;
      await createCli({
        name: 'app',
        version: '0.0.0',
        commands: [cmd],
        argv: ['mint-key', '--tenant', 'acme', '--role', 'reader', '--json'],
        stdout: (s) => {
          okOut += s;
        },
        stderr: () => undefined,
        exit: (c) => {
          okExit = c;
        },
      });
      expect(okExit).toBe(0);
      expect(JSON.parse(okOut.trim())).toMatchObject({ profile: 'workstation' });
      expect(profileStore.read('workstation')).toEqual({
        apiKey: 'sk_tenant_acme',
        role: 'reader',
      });

      // timeoutMs: 80 aborts fast while host consentTimeoutMs is 5000 ms.
      hangConsent = true;
      let timedOutExit = -1;
      const started = Date.now();
      await createCli({
        name: 'app',
        version: '0.0.0',
        commands: [cmd],
        argv: ['mint-key', '--tenant', 'acme', '--role', 'reader', '--json'],
        stdout: () => undefined,
        stderr: () => undefined,
        exit: (c) => {
          timedOutExit = c;
        },
      });
      expect(timedOutExit).not.toBe(0);
      expect(Date.now() - started).toBeLessThan(1_500);
    } finally {
      await transport.close();
      await handle.shutdown({ gracePeriodMs: 1_000 }).catch(() => undefined);
    }
  });

  test('regression: upstream stream close releases slot without extra pull, error sniffing is bounded, throwing journal.onError is isolated, locked stream logs once, and CLI path validates leading slash', async () => {
    const dir = makeTempDir();
    const journalPath = join(dir, 'reg-journal.jsonl');
    const journal = createLocalControlJournal({ path: journalPath });
    const guard = createLocalControlGuard({ journal, maxConcurrentRequests: 1 });

    // 1. Upstream closes SSE stream without consumer calling pull() again -> slot still releases via reader.closed!
    let closeUpstream: (() => void) | undefined;
    const wrappedSse = guard.wrapFetch(() => {
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('data: 1\n\n'));
          closeUpstream = () => controller.close();
        },
      });
      return new Response(stream, {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      });
    });
    const sseRes = await wrappedSse(new Request('http://localhost/v1/sse'), undefined);
    expect(guard.activeRequests()).toBe(1);
    const reader = sseRes.body?.getReader();
    expect(reader).toBeDefined();
    await reader?.read();
    closeUpstream?.();
    await Bun.sleep(20);
    expect(guard.activeRequests()).toBe(0);
    await reader?.cancel();

    // 2. Oversized (> 16 KiB) JSON error response finishes cleanly via bounded sniffing.
    const bigPayload = JSON.stringify({
      error: { code: 'TOO_BIG_TO_SNIFF', padding: 'x'.repeat(20_000) },
    });
    const wrappedBigErr = guard.wrapFetch(
      () =>
        new Response(bigPayload, {
          status: 500,
          headers: { 'content-type': 'application/json' },
        }),
    );
    const bigErrRes = await wrappedBigErr(
      new Request('http://localhost/v1/big-err'),
      undefined,
    );
    expect(bigErrRes.status).toBe(500);
    expect(await bigErrRes.text()).toBe(bigPayload);
    expect(guard.activeRequests()).toBe(0);
    await journal.flush();

    // 3. Throwing journal.onError is isolated and never produces an unhandled rejection.
    const symlinkPath = join(dir, 'broken-link.jsonl');
    symlinkSync(join(dir, 'missing-target.jsonl'), symlinkPath);
    const badCbJournal = createLocalControlJournal({
      path: symlinkPath,
      onError: () => {
        throw new Error('onError crashed');
      },
    });
    await badCbJournal.append({
      at: '2026-12-04T00:00:00.000Z',
      method: 'GET',
      path: '/v1/x',
      status: 200,
      durationMs: 1,
      client: { verified: false },
    });
    await badCbJournal.flush();

    // 4. Locked stream body records at most one journal entry (500, not 200 + 500).
    const lockJournalPath = join(dir, 'lock-once.jsonl');
    const lockJournal = createLocalControlJournal({ path: lockJournalPath });
    const lockGuard = createLocalControlGuard({ journal: lockJournal });
    const lockedWrapped = lockGuard.wrapFetch(() => {
      const stream = new ReadableStream({
        start(c) {
          c.close();
        },
      });
      stream.getReader();
      return new Response(stream, {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      });
    });
    await expect(
      lockedWrapped(new Request('http://localhost/v1/locked'), undefined),
    ).rejects.toThrow();
    await lockJournal.flush();
    const lockLines = readFileSync(lockJournalPath, 'utf8').trim().split('\n');
    expect(lockLines).toHaveLength(1);
    expect(JSON.parse(lockLines[0] ?? '{}')).toMatchObject({ status: 500 });

    // 5. defineLocalKeyInitCommand validates leading '/' on path eagerly.
    const profileStore = createCliProfileStore({
      directory: join(dir, 'p'),
      schema: z.strictObject({ apiKey: z.string() }),
    });
    expect(() =>
      defineLocalKeyInitCommand({
        name: 'init-key',
        input: z.object({}),
        socketPath: join(dir, 'x.sock'),
        path: 'relative-without-slash',
        profileStore,
        buildRequest: () => ({}),
        extractProfile: () => ({ apiKey: 'k' }),
      }),
    ).toThrow(TypeError);

    // 6. Aborted body read in consent issuance returns 499 REQUEST_ABORTED instead of 400.
    const issuance = createLocalConsentKeyIssuance({
      authorizeRequest: () => ({
        callerCanManageKeys: true,
        allowsKeyManagement: false,
        summary: 'test',
      }),
      consent: () => 'approve',
      issueKey: () => ({ apiKey: 'k' }),
    });
    const abortedHandler = createHandler({ services: [], rawRoutes: [issuance.route] });
    const ac = new AbortController();
    ac.abort();
    const abortedRes = await abortedHandler(
      new Request('http://localhost/v1/init-key', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
        signal: ac.signal,
      }),
      undefined,
    );
    expect(abortedRes.status).toBe(499);
    expect(await abortedRes.json()).toMatchObject({ error: { code: 'REQUEST_ABORTED' } });
  });

  test('local control journal enforces maxPendingWrites backpressure with onError, recovers after flush, and local-control primitives are exported from stitchkit/node', async () => {
    const dir = makeTempDir();
    const journalPath = join(dir, 'bounded-journal.jsonl');

    // Invalid maxPendingWrites fails eagerly via assertPositiveSafeInteger.
    expect(() =>
      createLocalControlJournal({ path: journalPath, maxPendingWrites: 0 }),
    ).toThrow(TypeError);
    expect(() =>
      createLocalControlJournal({ path: journalPath, maxPendingWrites: -2 }),
    ).toThrow(TypeError);

    const droppedErrors: unknown[] = [];
    const journal = createLocalControlJournal({
      path: journalPath,
      maxPendingWrites: 2,
      onError: (err) => droppedErrors.push(err),
    });

    const entryFor = (idx: number) => ({
      at: '2026-12-04T00:00:00.000Z',
      method: 'POST',
      path: `/v1/burst/${idx}`,
      status: 200,
      durationMs: idx,
      client: { verified: false as const },
    });

    // Fire 10 concurrent appends synchronously: 1 in-flight + 1 queued are kept, 8 are dropped via onError.
    await Promise.all(
      Array.from({ length: 10 }, (_, idx) => journal.append(entryFor(idx))),
    );
    await journal.flush();

    expect(droppedErrors).toHaveLength(8);
    expect(
      droppedErrors.every(
        (err) => err instanceof Error && err.message.includes('pending write limit'),
      ),
    ).toBe(true);
    const linesAfterBurst = readFileSync(journalPath, 'utf8').trim().split('\n');
    expect(linesAfterBurst).toHaveLength(2);
    expect(JSON.parse(linesAfterBurst[0] ?? '{}')).toMatchObject({ path: '/v1/burst/0' });
    expect(JSON.parse(linesAfterBurst[1] ?? '{}')).toMatchObject({ path: '/v1/burst/1' });

    // Once drained, subsequent appends succeed normally.
    await journal.append(entryFor(99));
    await journal.flush();
    const linesAfterRecovery = readFileSync(journalPath, 'utf8').trim().split('\n');
    expect(linesAfterRecovery).toHaveLength(3);
    expect(JSON.parse(linesAfterRecovery[2] ?? '{}')).toMatchObject({
      path: '/v1/burst/99',
    });

    // Re-exports in stitchkit/node point to the exact same implementations as stitchkit/server.
    expect(createNodeLocalControlGuard).toBe(createLocalControlGuard);
    expect(createNodeLocalControlJournal).toBe(createLocalControlJournal);
    expect(createNodeLocalConsentKeyIssuance).toBe(createLocalConsentKeyIssuance);
    expect(extractNodeReportedClient).toBe(extractReportedClient);
  });
});
