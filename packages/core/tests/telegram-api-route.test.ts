import { describe, expect, test } from 'bun:test';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  createTelegramApiRoute,
  createTelegramBotTransport,
  TELEGRAM_CLOUD_API_ROOT,
  TELEGRAM_CLOUD_FILE_LIMIT_BYTES,
  TELEGRAM_LOCAL_FILE_LIMIT_BYTES,
  TELEGRAM_UPDATE_BOUND_METHODS,
  type TelegramApiRouteState,
} from '../src/entrypoints/telegram';

interface LoopbackServer {
  readonly url: string;
  readonly port: number;
  close(): Promise<void>;
}

async function startServer(
  handler: (req: IncomingMessage, res: ServerResponse) => void,
  port = 0,
): Promise<LoopbackServer> {
  const server = createServer(handler);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => resolve());
  });
  const addr = server.address();
  if (addr === null || typeof addr === 'string') {
    throw new Error('Expected TCP address');
  }
  const bound: AddressInfo = addr;
  return {
    url: `http://127.0.0.1:${bound.port}`,
    port: bound.port,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

function sendJson(res: ServerResponse, body: unknown, status = 200): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json',
    'content-length': Buffer.byteLength(payload),
  });
  res.end(payload);
}

describe('createTelegramApiRoute', () => {
  test('probes healthy local Bot API, caches for aliveMs, reads waveform support, and supports cloud-only mode', async () => {
    expect(TELEGRAM_CLOUD_API_ROOT).toBe('https://api.telegram.org');
    expect(TELEGRAM_LOCAL_FILE_LIMIT_BYTES).toBe(2000 * 1024 * 1024);
    expect(TELEGRAM_CLOUD_FILE_LIMIT_BYTES).toBe(50 * 1024 * 1024);
    expect(TELEGRAM_UPDATE_BOUND_METHODS).toEqual([
      'getUpdates',
      'deleteWebhook',
      'getWebhookInfo',
      'getFile',
      'answerCallbackQuery',
    ]);

    let localGetMeCalls = 0;
    const local = await startServer((req, res) => {
      if (req.url?.endsWith('/getMe')) {
        localGetMeCalls += 1;
        sendJson(res, {
          ok: true,
          result: {
            id: 700300,
            is_bot: true,
            first_name: 'LocalBot',
            supports_voice_waveform: true,
            voice_waveform_version: 1,
          },
        });
        return;
      }
      sendJson(res, { ok: true, result: { message_id: 11 } });
    });

    try {
      let clock = 10_000;
      const changes: Array<{
        readonly next: TelegramApiRouteState;
        readonly previous: TelegramApiRouteState;
      }> = [];
      const route = createTelegramApiRoute({
        token: '700300:route-healthy-token',
        localRoot: local.url,
        cloudRoot: 'https://cloud.example.test',
        localFileLimitBytes: 1_500_000_000,
        cloudFileLimitBytes: 45_000_000,
        probeTimeoutMs: 2_000,
        aliveMs: 15_000,
        retryMs: 30_000,
        fetch: createTelegramBotTransport({ connectBudgetMs: 1_000 }),
        now: () => clock,
        onStateChange: (next, previous) => changes.push({ next, previous }),
      });

      const first = await route.resolve();
      expect(first).toEqual({
        name: 'local',
        root: local.url,
        fileLimitBytes: 1_500_000_000,
        degraded: null,
        supportsVoiceWaveform: true,
        voiceWaveformVersion: 1,
      });
      expect(localGetMeCalls).toBe(1);
      expect(changes).toHaveLength(1);

      // Inside aliveMs, resolve() uses cache without re-probing.
      clock += 10_000;
      const cached = await route.resolve();
      expect(cached).toEqual(first);
      expect(localGetMeCalls).toBe(1);

      // Past aliveMs, re-probes cleanly.
      clock += 6_000;
      await route.resolve();
      expect(localGetMeCalls).toBe(2);

      // Cloud-only mode (localRoot: null) skips probing altogether.
      const cloudOnly = createTelegramApiRoute({
        token: '700301:cloud-only',
        localRoot: null,
        cloudRoot: 'https://cloud.example.test',
      });
      expect(await cloudOnly.resolve()).toEqual({
        name: 'cloud',
        root: 'https://cloud.example.test',
        fileLimitBytes: TELEGRAM_CLOUD_FILE_LIMIT_BYTES,
        degraded: null,
        supportsVoiceWaveform: false,
        voiceWaveformVersion: null,
      });
    } finally {
      await local.close();
    }
  });

  test('falls back local -> cloud on ECONNREFUSED / TelegramNotDispatchedError and recovers after retryMs', async () => {
    let cloudSends = 0;
    const cloud = await startServer((req, res) => {
      if (req.url?.endsWith('/sendMessage')) {
        cloudSends += 1;
        sendJson(res, { ok: true, result: { message_id: 200 + cloudSends } });
        return;
      }
      sendJson(res, { ok: true, result: true });
    });

    // Grab an unused loopback port, then close it so connections fail with ECONNREFUSED.
    const probeLocal = await startServer((_req, res) =>
      sendJson(res, { ok: true, result: {} }),
    );
    const localPort = probeLocal.port;
    const localUrl = probeLocal.url;
    await probeLocal.close();

    let restartedLocal: LoopbackServer | undefined;
    try {
      let clock = 50_000;
      const transitions: string[] = [];
      const route = createTelegramApiRoute({
        token: '700302:failover-token',
        localRoot: localUrl,
        cloudRoot: cloud.url,
        probeTimeoutMs: 1_000,
        aliveMs: 10_000,
        retryMs: 30_000,
        fetch: createTelegramBotTransport({
          connectBudgetMs: 400,
          connectAttemptMs: 200,
        }),
        now: () => clock,
        onStateChange: (next) =>
          transitions.push(`${next.name}:${next.degraded !== null}`),
      });

      // Local is down before send: probe degrades cleanly to cloud and call succeeds on cloud.
      const first = await route.call('sendMessage', {
        params: { chat_id: 1, text: 'hello' },
      });
      expect(first.route.name).toBe('cloud');
      expect(first.route.degraded).not.toBeNull();
      expect(first.result).toEqual({ message_id: 201 });
      expect(cloudSends).toBe(1);

      // Now bring local up, stay inside retryMs -> stays on cloud until retryMs passes.
      restartedLocal = await startServer((req, res) => {
        if (req.url?.endsWith('/getMe')) {
          sendJson(res, {
            ok: true,
            result: {
              id: 700302,
              supports_voice_waveform: true,
              voice_waveform_version: 1,
            },
          });
          return;
        }
        sendJson(res, { ok: true, result: { message_id: 901 } });
      }, localPort);

      clock += 15_000;
      expect((await route.resolve()).name).toBe('cloud');

      // Advance past retryMs -> recovers back to local.
      clock += 20_000;
      const recovered = await route.call('sendMessage', {
        params: { chat_id: 1, text: 'back on local' },
      });
      expect(recovered.route.name).toBe('local');
      expect(recovered.route.degraded).toBeNull();
      expect(recovered.route.supportsVoiceWaveform).toBe(true);
      expect(recovered.result).toEqual({ message_id: 901 });

      // Now kill local while state is cached as healthy -> call() gets TelegramNotDispatchedError
      // and fails over ONCE to cloud!
      await restartedLocal.close();
      restartedLocal = undefined;

      const failover = await route.call('sendMessage', {
        params: { chat_id: 1, text: 'mid-cache failover' },
      });
      expect(failover.route.name).toBe('cloud');
      expect(failover.route.degraded).not.toBeNull();
      expect(failover.result).toEqual({ message_id: 202 });
      expect(cloudSends).toBe(2);
      expect(transitions).toEqual(['cloud:true', 'local:false', 'cloud:true']);
    } finally {
      if (restartedLocal) await restartedLocal.close();
      await cloud.close();
    }
  });

  test('NEVER fails over to cloud when local drops the connection after request dispatch', async () => {
    let cloudCalls = 0;
    const cloud = await startServer((_req, res) => {
      cloudCalls += 1;
      sendJson(res, { ok: true, result: { message_id: 999 } });
    });

    let localDispatches = 0;
    const local = await startServer((req, res) => {
      if (req.url?.endsWith('/getMe')) {
        sendJson(res, { ok: true, result: { id: 700303 } });
        return;
      }
      // Request bytes were received by local server -> destroy socket without sending response!
      localDispatches += 1;
      req.resume();
      req.once('end', () => {
        res.socket?.destroy();
      });
    });

    try {
      const route = createTelegramApiRoute({
        token: '700303:no-dup-on-drop',
        localRoot: local.url,
        cloudRoot: cloud.url,
        fetch: createTelegramBotTransport({
          connectBudgetMs: 1_000,
          responseTimeoutMs: 2_000,
        }),
      });

      expect((await route.resolve()).name).toBe('local');

      await expect(
        route.call('sendMessage', {
          params: { chat_id: 1, text: 'must not duplicate' },
        }),
      ).rejects.toThrow();
      expect(localDispatches).toBe(1);
      expect(cloudCalls).toBe(0);
    } finally {
      await local.close();
      await cloud.close();
    }
  });

  test('separates update-bound methods from outbound routing so file_id and callbacks stay pinned', async () => {
    const hits: string[] = [];
    const local = await startServer((req, res) => {
      hits.push(`local:${req.url?.split('/').at(-1)}`);
      sendJson(res, { ok: true, result: { file_path: 'local/a.jpg' } });
    });
    const cloud = await startServer((req, res) => {
      hits.push(`cloud:${req.url?.split('/').at(-1)}`);
      sendJson(res, { ok: true, result: true });
    });

    try {
      const route = createTelegramApiRoute({
        token: '700304:update-bound',
        localRoot: local.url,
        cloudRoot: cloud.url,
      });

      for (const method of TELEGRAM_UPDATE_BOUND_METHODS) {
        await expect(route.call(method)).rejects.toThrow(TypeError);
      }

      const file = await route.callUpdateBound('local', 'getFile', {
        params: { file_id: 'f1' },
      });
      expect(file).toEqual({ file_path: 'local/a.jpg' });

      const ack = await route.callUpdateBound('cloud', 'answerCallbackQuery', {
        params: { callback_query_id: 'cb1' },
      });
      expect(ack).toBe(true);
      expect(hits).toEqual(['local:getFile', 'cloud:answerCallbackQuery']);

      const cloudOnly = createTelegramApiRoute({
        token: '700304:update-bound',
        localRoot: null,
        cloudRoot: cloud.url,
      });
      await expect(cloudOnly.callUpdateBound('local', 'getFile')).rejects.toThrow(
        TypeError,
      );
    } finally {
      await local.close();
      await cloud.close();
    }
  });

  test('degrades to cloud when local probe times out at probeTimeoutMs', async () => {
    const pendingRes: ServerResponse[] = [];
    const hangingLocal = await startServer((_req, res) => {
      pendingRes.push(res);
    });
    try {
      const route = createTelegramApiRoute({
        token: '700305:probe-timeout',
        localRoot: hangingLocal.url,
        cloudRoot: 'https://cloud.example.test',
        probeTimeoutMs: 60,
        fetch: createTelegramBotTransport({
          connectBudgetMs: 1_000,
          responseTimeoutMs: 5_000,
        }),
      });

      const resolved = await route.resolve();
      expect(resolved.name).toBe('cloud');
      expect(resolved.degraded).not.toBeNull();
    } finally {
      for (const res of pendingRes) res.socket?.destroy();
      await hangingLocal.close();
    }
  });
});
