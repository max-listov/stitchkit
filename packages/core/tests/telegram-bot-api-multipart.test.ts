import { afterEach, describe, expect, test } from 'bun:test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http';
import { createServer as createNetServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { listenFetchable } from '../scripts/consumer-lane/fixture-support/listen-fetchable.mjs';
import {
  callTelegramBotApi,
  classifyTelegramSendFailure,
  createTelegramApiRoute,
  createTelegramBotTransport,
  sendTelegramMediaGroups,
  TelegramBotApiError,
  type TelegramBotApiFile,
  TelegramNotDispatchedError,
  telegramOutboundBudget,
} from '../src/entrypoints/telegram';

interface CapturedRequest {
  readonly method: string;
  readonly url: string;
  readonly contentType: string;
  readonly contentLength: string | undefined;
  readonly rawBody: Buffer;
}

const servers: Server[] = [];

afterEach(async () => {
  await Promise.all(
    servers
      .splice(0)
      .map((server) => new Promise<void>((resolve) => server.close(() => resolve()))),
  );
});

async function startServer(
  respond: (request: CapturedRequest, response: ServerResponse) => void,
): Promise<{ readonly apiRoot: string; readonly requests: CapturedRequest[] }> {
  const requests: CapturedRequest[] = [];
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const captured: CapturedRequest = {
        method: req.method ?? '',
        url: req.url ?? '',
        contentType: req.headers['content-type'] ?? '',
        contentLength: req.headers['content-length'],
        rawBody: Buffer.concat(chunks),
      };
      requests.push(captured);
      respond(captured, res);
    });
  });
  servers.push(server);
  const port = await listenFetchable(server, '127.0.0.1');
  return { apiRoot: `http://127.0.0.1:${port}`, requests };
}

async function closedPort(): Promise<number> {
  const server = createNetServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (address === null || typeof address === 'string')
    throw new Error('expected TCP port');
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return address.port;
}

function sendJson(response: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  response.writeHead(status, {
    'content-type': 'application/json',
    'content-length': Buffer.byteLength(payload),
  });
  response.end(payload);
}

function requireCaptured(
  requests: readonly CapturedRequest[],
  index: number,
): CapturedRequest {
  const captured = requests[index];
  if (captured === undefined)
    throw new Error(`expected captured request at index ${index}`);
  return captured;
}

function requireFile(form: FormData, key: string): File {
  const entry = form.get(key);
  if (!(entry instanceof File))
    throw new Error(`expected File for multipart field "${key}"`);
  return entry;
}

async function parseMultipart(captured: CapturedRequest): Promise<FormData> {
  const bytes = new Uint8Array(captured.rawBody.byteLength);
  bytes.set(captured.rawBody);
  return new Response(bytes, {
    headers: { 'content-type': captured.contentType },
  }).formData();
}

/** Extract the raw header block of one named multipart part by splitting on the wire boundary. */
function rawPartHeaders(captured: CapturedRequest, partName: string): string {
  const match = /boundary=([^\s;]+)/i.exec(captured.contentType);
  if (!match?.[1])
    throw new Error(`missing multipart boundary in "${captured.contentType}"`);
  const boundary = match[1].replace(/^"|"$/g, '');
  const parts = captured.rawBody.toString('latin1').split(`--${boundary}`);
  for (const part of parts) {
    const splitAt = part.indexOf('\r\n\r\n');
    if (splitAt < 0) continue;
    const headerBlock = part.slice(0, splitAt);
    if (headerBlock.includes(`name="${partName}"`)) return headerBlock;
  }
  throw new Error(`multipart part "${partName}" not found`);
}

const JPEG_A = new Uint8Array([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x80, 0xfe,
  0xff, 0xd9,
]);
const JPEG_B = new Uint8Array([
  0xff, 0xd8, 0xff, 0xe1, 0x00, 0x08, 0x45, 0x78, 0x69, 0x66, 0x00, 0x00, 0x7f, 0x81,
  0xff, 0xd9,
]);

describe('callTelegramBotApi multipart file uploads', () => {
  test('sendPhoto uploads raw bytes, scalar params and JSON objects as multipart/form-data over createTelegramBotTransport', async () => {
    const { apiRoot, requests } = await startServer((_, res) =>
      sendJson(res, 200, { ok: true, result: { message_id: 42 } }),
    );
    const token = '123456:AAH_secret_token_value';
    const pooled = Buffer.from([0xaa, 0xbb, ...JPEG_A, 0xcc]).subarray(
      2,
      2 + JPEG_A.byteLength,
    );
    const replyMarkup = {
      inline_keyboard: [[{ text: 'Open order', url: 'https://example.test/orders/4' }]],
    };
    const result = await callTelegramBotApi({
      token,
      method: 'sendPhoto',
      apiRoot,
      fetch: createTelegramBotTransport(),
      params: {
        chat_id: -1001234567890,
        message_thread_id: 2,
        caption: '<b>Order #4</b> · Žéñïçø 🦖',
        parse_mode: 'HTML',
        has_spoiler: true,
        reply_markup: replyMarkup,
        disable_notification: undefined,
        photo: undefined,
      },
      files: {
        photo: { bytes: pooled, filename: 'order-4.jpg', contentType: 'image/jpeg' },
      },
    });

    expect(result).toEqual({ message_id: 42 });
    expect(requests).toHaveLength(1);
    const captured = requireCaptured(requests, 0);
    expect(captured.method).toBe('POST');
    expect(captured.url).toBe(`/bot${token}/sendPhoto`);
    expect(captured.contentType).toMatch(/^multipart\/form-data;\s*boundary=/i);
    expect(captured.contentLength).toBe(String(captured.rawBody.byteLength));

    const photoHeaders = rawPartHeaders(captured, 'photo');
    expect(photoHeaders).toContain('name="photo"; filename="order-4.jpg"');
    expect(photoHeaders).toMatch(/content-type:\s*image\/jpeg\b/i);

    const form = await parseMultipart(captured);
    expect(form.get('chat_id')).toBe('-1001234567890');
    expect(form.get('message_thread_id')).toBe('2');
    expect(form.get('caption')).toBe('<b>Order #4</b> · Žéñïçø 🦖');
    expect(form.get('parse_mode')).toBe('HTML');
    expect(form.get('has_spoiler')).toBe('true');
    expect(form.get('disable_notification')).toBeNull();
    expect(JSON.parse(String(form.get('reply_markup')))).toEqual(replyMarkup);

    const uploaded = requireFile(form, 'photo');
    expect(uploaded.name).toBe('order-4.jpg');
    expect(new Uint8Array(await uploaded.arrayBuffer())).toEqual(JPEG_A);
  });

  test('sendMediaGroup with attach:// uploads multiple files, works with telegramOutboundBudget weight and pauses only the 429 chat', async () => {
    let callCount = 0;
    const { apiRoot, requests } = await startServer((captured, res) => {
      callCount += 1;
      if (callCount === 2) {
        sendJson(res, 429, {
          ok: false,
          error_code: 429,
          description: 'Too Many Requests: retry after 2',
          parameters: { retry_after: 2 },
        });
        return;
      }
      sendJson(res, 200, {
        ok: true,
        result: captured.url.endsWith('/sendMediaGroup')
          ? [{ message_id: 10 }, { message_id: 11 }]
          : { message_id: 12 },
      });
    });

    let now = 0;
    const token = `777777:AAH_budget_secret_${crypto.randomUUID()}`;
    const budget = telegramOutboundBudget({
      token,
      messagesPerSecond: 20,
      now: () => now,
      sleep: async (ms) => {
        await Promise.resolve();
        now += ms;
      },
    });
    const transport = createTelegramBotTransport();
    const albumParams = {
      chat_id: -100555,
      message_thread_id: 7,
      media: [
        {
          type: 'photo',
          media: 'attach://photo0',
          caption: 'Item 1',
          parse_mode: 'HTML',
        },
        { type: 'photo', media: 'attach://photo1' },
      ],
    };
    const albumFiles: Readonly<Record<string, TelegramBotApiFile>> = {
      photo0: { bytes: JPEG_A, filename: '0.jpg', contentType: 'image/jpeg' },
      photo1: { bytes: JPEG_B, filename: '1.jpg' },
    };

    const sent = await budget.run('sendMediaGroup', albumParams, undefined, () =>
      callTelegramBotApi({
        token,
        method: 'sendMediaGroup',
        apiRoot,
        fetch: transport,
        params: albumParams,
        files: albumFiles,
      }),
    );
    expect(sent).toEqual([{ message_id: 10 }, { message_id: 11 }]);
    expect(budget.stats().messages).toBe(2);

    const firstCaptured = requireCaptured(requests, 0);
    const photo0Headers = rawPartHeaders(firstCaptured, 'photo0');
    expect(photo0Headers).toContain('name="photo0"; filename="0.jpg"');
    expect(photo0Headers).toMatch(/content-type:\s*image\/jpeg\b/i);
    const photo1Headers = rawPartHeaders(firstCaptured, 'photo1');
    expect(photo1Headers).toContain('name="photo1"; filename="1.jpg"');
    expect(photo1Headers).toMatch(/content-type:\s*application\/octet-stream\b/i);

    const firstForm = await parseMultipart(firstCaptured);
    expect(JSON.parse(String(firstForm.get('media')))).toEqual(albumParams.media);
    expect(new Uint8Array(await requireFile(firstForm, 'photo0').arrayBuffer())).toEqual(
      JPEG_A,
    );
    expect(new Uint8Array(await requireFile(firstForm, 'photo1').arrayBuffer())).toEqual(
      JPEG_B,
    );

    const beforeSecond = now;
    const refusal = await budget
      .run('sendMediaGroup', albumParams, undefined, () =>
        callTelegramBotApi({
          token,
          method: 'sendMediaGroup',
          apiRoot,
          fetch: transport,
          params: albumParams,
          files: albumFiles,
        }),
      )
      .then(
        () => null,
        (error: unknown) => error,
      );
    expect(now - beforeSecond).toBeCloseTo(100, 3);
    expect(refusal).toBeInstanceOf(TelegramBotApiError);
    expect(refusal).toMatchObject({
      method: 'sendMediaGroup',
      error_code: 429,
      parameters: { retry_after: 2 },
    });
    expect(String(refusal)).not.toContain(token);
    expect(budget.stats().pausedChats).toBe(1);
    expect(budget.stats().pausedForMs).toBe(0);

    const beforeOtherChat = now;
    await budget.run('sendMessage', { chat_id: -100999, text: 'other' }, undefined, () =>
      callTelegramBotApi({
        token,
        method: 'sendMessage',
        apiRoot,
        fetch: transport,
        params: { chat_id: -100999, text: 'other' },
      }),
    );
    expect(now - beforeOtherChat).toBeLessThan(200);

    const beforePausedChat = now;
    await budget.run(
      'sendMessage',
      { chat_id: -100555, text: 'resumed' },
      undefined,
      () =>
        callTelegramBotApi({
          token,
          method: 'sendMessage',
          apiRoot,
          fetch: transport,
          params: { chat_id: -100555, text: 'resumed' },
        }),
    );
    expect(now - beforePausedChat).toBeGreaterThanOrEqual(1_800);
  });

  test('supports Blob, File, RFC 9110 media types, isolates Uint8Array mutations, and keeps JSON when files is omitted or empty', async () => {
    const { apiRoot, requests } = await startServer((_, res) =>
      sendJson(res, 200, { ok: true, result: true }),
    );
    const transport = createTelegramBotTransport();

    await callTelegramBotApi({
      token: '1:s',
      method: 'sendMessage',
      apiRoot,
      fetch: transport,
      params: { chat_id: 1, text: 'plain' },
    });
    await callTelegramBotApi({
      token: '1:s',
      method: 'sendMessage',
      apiRoot,
      fetch: transport,
      params: { chat_id: 1, text: 'empty-files' },
      files: {},
    });
    expect(requireCaptured(requests, 0).contentType).toBe('application/json');
    expect(requireCaptured(requests, 0).rawBody.toString('utf8')).toBe(
      '{"chat_id":1,"text":"plain"}',
    );
    expect(requireCaptured(requests, 1).contentType).toBe('application/json');
    expect(requireCaptured(requests, 1).rawBody.toString('utf8')).toBe(
      '{"chat_id":1,"text":"empty-files"}',
    );

    const svgBytes = new TextEncoder().encode('<svg/>');
    const noteBytes = new TextEncoder().encode('notes');
    await callTelegramBotApi({
      token: '1:s',
      method: 'sendDocument',
      apiRoot,
      params: { chat_id: 1 },
      files: {
        plainBlob: new Blob([JPEG_A], { type: 'image/jpeg' }),
        namedFile: new File([JPEG_B], 'thumb.jpg', { type: 'IMAGE/JPEG' }),
        svg: { bytes: svgBytes, filename: 'mark.svg', contentType: 'image/svg+xml' },
        txtTight: {
          bytes: noteBytes,
          filename: 'a.txt',
          contentType: 'text/plain;charset=utf-8',
        },
        txtQuoted: {
          bytes: noteBytes,
          filename: 'b.txt',
          contentType: 'text/plain; charset="utf-8"',
        },
      },
    });
    const captured = requireCaptured(requests, 2);
    expect(rawPartHeaders(captured, 'plainBlob')).toContain(
      'name="plainBlob"; filename="blob"',
    );
    expect(rawPartHeaders(captured, 'plainBlob')).toMatch(
      /content-type:\s*image\/jpeg\b/i,
    );
    expect(rawPartHeaders(captured, 'namedFile')).toContain(
      'name="namedFile"; filename="thumb.jpg"',
    );
    expect(rawPartHeaders(captured, 'namedFile')).toMatch(
      /content-type:\s*image\/jpeg\b/i,
    );
    expect(rawPartHeaders(captured, 'svg')).toMatch(/content-type:\s*image\/svg\+xml\b/i);
    expect(rawPartHeaders(captured, 'txtTight')).toMatch(
      /content-type:\s*text\/plain;charset=utf-8\b/i,
    );
    expect(rawPartHeaders(captured, 'txtQuoted')).toMatch(
      /content-type:\s*text\/plain;\s*charset="utf-8"/i,
    );

    const parsed = await parseMultipart(captured);
    expect(new Uint8Array(await requireFile(parsed, 'plainBlob').arrayBuffer())).toEqual(
      JPEG_A,
    );
    expect(new Uint8Array(await requireFile(parsed, 'namedFile').arrayBuffer())).toEqual(
      JPEG_B,
    );
    expect(new Uint8Array(await requireFile(parsed, 'svg').arrayBuffer())).toEqual(
      svgBytes,
    );

    const mutable = new Uint8Array([1, 2, 3, 4]);
    let capturedBytes: Uint8Array | undefined;
    const pending = callTelegramBotApi({
      token: '1:s',
      method: 'sendDocument',
      params: { chat_id: 1 },
      files: { document: { bytes: mutable, filename: 'snap.bin' } },
      fetch: async (_url, init) => {
        await Bun.sleep(10);
        if (!(init.body instanceof FormData)) throw new Error('expected FormData body');
        capturedBytes = new Uint8Array(
          await requireFile(init.body, 'document').arrayBuffer(),
        );
        return Response.json({ ok: true, result: true });
      },
    });
    mutable.fill(0xff);
    await pending;
    expect(capturedBytes).toEqual(new Uint8Array([1, 2, 3, 4]));
  });

  test('preserves TelegramNotDispatchedError and masks the bot token on multipart transport failures', async () => {
    const token = '999888:AAH_very_secret_multipart_token';
    const port = await closedPort();
    const notDispatched = await callTelegramBotApi({
      token,
      method: 'sendPhoto',
      apiRoot: `http://127.0.0.1:${port}`,
      params: { chat_id: 1 },
      files: { photo: { bytes: JPEG_A, filename: 'a.jpg', contentType: 'image/jpeg' } },
      fetch: createTelegramBotTransport({ connectAttemptMs: 150, connectBudgetMs: 300 }),
    }).then(
      () => null,
      (error: unknown) => error,
    );
    expect(notDispatched).toBeInstanceOf(TelegramNotDispatchedError);
    expect(classifyTelegramSendFailure(notDispatched)).toMatchObject({
      reason: 'not-dispatched',
      retryable: true,
    });
    expect(String(notDispatched)).not.toContain(token);

    const transportError = await callTelegramBotApi({
      token,
      method: 'sendPhoto',
      params: { chat_id: 1 },
      files: { photo: { bytes: JPEG_A, filename: 'a.jpg', contentType: 'image/jpeg' } },
      fetch: async () => {
        throw new TypeError(
          `socket closed for https://api.telegram.org/bot${token}/sendPhoto`,
        );
      },
    }).then(
      () => null,
      (error: unknown) => error,
    );
    expect(transportError).toBeInstanceOf(Error);
    expect(transportError).not.toBeInstanceOf(TelegramNotDispatchedError);
    expect(String(transportError)).toContain('sendPhoto');
    expect(String(transportError)).not.toContain(token);
  });

  test('an already aborted signal rejects before reading files or calling fetch', async () => {
    const controller = new AbortController();
    const reason = new Error('cancelled before upload');
    controller.abort(reason);
    let fetchCalls = 0;
    let fileReads = 0;
    const files: Record<string, TelegramBotApiFile> = {};
    Object.defineProperty(files, 'photo', {
      enumerable: true,
      get() {
        fileReads += 1;
        return { bytes: JPEG_A, filename: 'invalid/path.jpg', contentType: 'bad' };
      },
    });
    await expect(
      callTelegramBotApi({
        token: '1:secret',
        method: 'sendPhoto',
        params: { chat_id: 1 },
        files,
        signal: controller.signal,
        fetch: async () => {
          fetchCalls += 1;
          return Response.json({ ok: true, result: true });
        },
      }),
    ).rejects.toBe(reason);
    expect(fileReads).toBe(0);
    expect(fetchCalls).toBe(0);
  });

  test('fails closed before dispatch on invalid files, filenames, MIME types, key collisions and nested binaries', async () => {
    const token = '555444:AAH_never_leak_me';
    let fetchCalls = 0;
    const spyFetch = async () => {
      fetchCalls += 1;
      return Response.json({ ok: true, result: true });
    };
    const validFile: TelegramBotApiFile = { bytes: JPEG_A, filename: 'a.jpg' };
    const circular: Record<string, unknown> = {};
    circular.self = circular;

    const invalidCases: readonly {
      readonly label: string;
      readonly params?: unknown;
      readonly files?: unknown;
    }[] = [
      { label: 'non-plain files Blob', files: new Blob(['x']) },
      { label: 'non-plain files Array', files: [] },
      { label: 'non-plain params string', params: 'bad', files: { photo: validFile } },
      { label: 'undefined file entry', files: { photo: undefined } },
      { label: 'null file entry', files: { photo: null } },
      {
        label: 'non-Uint8Array bytes',
        files: { photo: { bytes: 'abc', filename: 'a.jpg' } },
      },
      { label: 'empty filename', files: { photo: { bytes: JPEG_A, filename: '   ' } } },
      {
        label: 'slash in filename',
        files: { photo: { bytes: JPEG_A, filename: 'a/b.jpg' } },
      },
      {
        label: 'backslash in filename',
        files: { photo: { bytes: JPEG_A, filename: 'a\\b.jpg' } },
      },
      {
        label: 'quote in filename',
        files: { photo: { bytes: JPEG_A, filename: 'a"b.jpg' } },
      },
      {
        label: 'trailing CRLF in filename',
        files: { photo: { bytes: JPEG_A, filename: 'a.jpg\r\n' } },
      },
      {
        label: 'leading LF in File.name',
        files: { photo: new File([JPEG_A], '\na.jpg') },
      },
      { label: 'empty File.name', files: { photo: new File([JPEG_A], '   ') } },
      {
        label: 'empty contentType',
        files: { photo: { bytes: JPEG_A, filename: 'a.jpg', contentType: '' } },
      },
      {
        label: 'non-string contentType',
        files: { photo: { bytes: JPEG_A, filename: 'a.jpg', contentType: 123 } },
      },
      {
        label: 'CRLF in contentType',
        files: {
          photo: { bytes: JPEG_A, filename: 'a.jpg', contentType: 'image/jpeg\r\n' },
        },
      },
      {
        label: 'surrounding spaces in contentType',
        files: {
          photo: { bytes: JPEG_A, filename: 'a.jpg', contentType: ' image/jpeg ' },
        },
      },
      {
        label: 'Unicode NBSP in contentType',
        files: {
          photo: {
            bytes: JPEG_A,
            filename: 'a.jpg',
            contentType: 'image/jpeg\u00A0;charset=utf-8',
          },
        },
      },
      {
        label: 'invalid MIME syntax',
        files: {
          photo: { bytes: JPEG_A, filename: 'a.jpg', contentType: 'not a mime;;;' },
        },
      },
      {
        label: 'invalid Blob.type',
        files: { photo: new Blob([JPEG_A], { type: 'not a mime;;;' }) },
      },
      {
        label: 'untrimmed Blob.type',
        files: { photo: new Blob([JPEG_A], { type: ' image/jpeg ' }) },
      },
      { label: 'empty file key', files: { '': validFile } },
      { label: 'file key with quote', files: { 'bad"key': validFile } },
      { label: 'file key with CRLF', files: { 'bad\r\nkey': validFile } },
      { label: 'file key with whitespace', files: { ' photo ': validFile } },
      { label: 'empty param key', params: { '': 'x' }, files: { photo: validFile } },
      {
        label: 'param key with quote',
        params: { 'bad"key': 'x' },
        files: { photo: validFile },
      },
      {
        label: 'param key with CRLF',
        params: { 'bad\r\nkey': 'x' },
        files: { photo: validFile },
      },
      {
        label: 'param key with whitespace',
        params: { ' chat_id ': 1 },
        files: { photo: validFile },
      },
      {
        label: 'params/files collision',
        params: { chat_id: 1, photo: 'attach://photo' },
        files: { photo: validFile },
      },
      {
        label: 'null param value',
        params: { chat_id: 1, reply_markup: null },
        files: { photo: validFile },
      },
      {
        label: 'non-finite number param',
        params: { chat_id: Number.NaN },
        files: { photo: validFile },
      },
      { label: 'bigint param', params: { chat_id: 1n }, files: { photo: validFile } },
      {
        label: 'Date param value',
        params: { chat_id: 1, when: new Date() },
        files: { photo: validFile },
      },
      {
        label: 'top-level Buffer in params',
        params: { chat_id: 1, extra: Buffer.from([1, 2]) },
        files: { photo: validFile },
      },
      {
        label: 'nested Buffer in params.media',
        params: { chat_id: 1, media: [{ type: 'photo', media: Buffer.from([1, 2]) }] },
        files: { photo0: validFile },
      },
      {
        label: 'nested Blob in params.media',
        params: { chat_id: 1, media: [{ type: 'photo', media: new Blob(['x']) }] },
        files: { photo0: validFile },
      },
      {
        label: 'nested Uint8Array in params.media',
        params: { chat_id: 1, media: [{ type: 'photo', media: new Uint8Array([1]) }] },
        files: { photo0: validFile },
      },
      {
        label: 'nested DataView in params',
        params: { chat_id: 1, extra: { v: new DataView(new ArrayBuffer(4)) } },
        files: { photo0: validFile },
      },
      {
        label: 'nested ArrayBuffer in params',
        params: { chat_id: 1, extra: { b: new ArrayBuffer(4) } },
        files: { photo0: validFile },
      },
      {
        label: 'nested SharedArrayBuffer in params',
        params: { chat_id: 1, extra: { s: new SharedArrayBuffer(4) } },
        files: { photo0: validFile },
      },
      {
        label: 'nested toJSON returning NaN',
        params: { chat_id: 1, extra: { a: { toJSON: () => Number.NaN } } },
        files: { photo0: validFile },
      },
      {
        label: 'nested Infinity in params object',
        params: { chat_id: 1, extra: { score: Number.POSITIVE_INFINITY } },
        files: { photo0: validFile },
      },
      {
        label: 'circular object in params',
        params: { chat_id: 1, extra: circular },
        files: { photo0: validFile },
      },
    ];

    const callUntyped: (input: unknown) => Promise<unknown> = (input) =>
      Reflect.apply(callTelegramBotApi, undefined, [input]);

    for (const item of invalidCases) {
      const error = await callUntyped({
        token,
        method: 'sendPhoto',
        params: item.params,
        files: item.files,
        fetch: spyFetch,
      }).then(
        () => null,
        (thrown: unknown) => thrown,
      );
      expect(error, item.label).toBeInstanceOf(TypeError);
      expect(String(error), item.label).not.toContain(token);
    }
    expect(fetchCalls).toBe(0);

    const nullProtoParams: Record<string, unknown> = Object.create(null);
    nullProtoParams.chat_id = 1;
    const ok = await callTelegramBotApi({
      token,
      method: 'sendDocument',
      params: nullProtoParams,
      files: {
        toString: { bytes: JPEG_A, filename: 'ok.jpg', contentType: 'image/jpeg' },
      },
      fetch: async () => Response.json({ ok: true, result: { ok: 1 } }),
    });
    expect(ok).toEqual({ ok: 1 });
  });

  test('streams disk { path, filename, contentType } files without RAM buffering over transport and fetch, preserving filenames and mixing with bytes/Blob', async () => {
    const { apiRoot, requests } = await startServer((_, res) =>
      sendJson(res, 200, { ok: true, result: { message_id: 99 } }),
    );
    const dir = await mkdtemp(join(tmpdir(), 'stitchkit-tg-stream-upload-'));
    try {
      const videoBytes = new Uint8Array(300 * 1024);
      for (let i = 0; i < videoBytes.byteLength; i += 1) videoBytes[i] = (i * 31) & 0xff;
      const videoPath = join(dir, 'clip.mp4');
      await writeFile(videoPath, videoBytes);

      const transport = createTelegramBotTransport();
      const result = await callTelegramBotApi({
        token: '123456:AAH_disk_stream_secret',
        method: 'sendVideo',
        apiRoot,
        fetch: transport,
        params: {
          chat_id: -100777,
          caption: 'Streamed 2 GiB-capable upload',
          supports_streaming: true,
        },
        files: {
          video: {
            path: videoPath,
            filename: 'Žéñïçø-clip.mp4',
            contentType: 'video/mp4',
          },
          thumbnail: { bytes: JPEG_A, filename: 'thumb.jpg', contentType: 'image/jpeg' },
          extra: new Blob([JPEG_B], { type: 'image/jpeg' }),
        },
      });
      expect(result).toEqual({ message_id: 99 });

      const viaTransport = requireCaptured(requests, 0);
      expect(viaTransport.contentType).toMatch(/^multipart\/form-data;\s*boundary=/i);
      expect(viaTransport.contentLength).toBe(String(viaTransport.rawBody.byteLength));
      expect(rawPartHeaders(viaTransport, 'video')).toContain(
        `name="video"; filename="${Buffer.from('Žéñïçø-clip.mp4', 'utf8').toString('latin1')}"`,
      );
      expect(rawPartHeaders(viaTransport, 'video')).toMatch(
        /content-type:\s*video\/mp4\b/i,
      );
      const formTransport = await parseMultipart(viaTransport);
      expect(formTransport.get('chat_id')).toBe('-100777');
      expect(formTransport.get('supports_streaming')).toBe('true');
      expect(
        new Uint8Array(await requireFile(formTransport, 'video').arrayBuffer()),
      ).toEqual(videoBytes);
      expect(
        new Uint8Array(await requireFile(formTransport, 'thumbnail').arrayBuffer()),
      ).toEqual(JPEG_A);
      expect(
        new Uint8Array(await requireFile(formTransport, 'extra').arrayBuffer()),
      ).toEqual(JPEG_B);

      // Standard fetch also streams the same disk file cleanly with exact Content-Length.
      await callTelegramBotApi({
        token: '123456:AAH_disk_stream_secret',
        method: 'sendDocument',
        apiRoot,
        params: { chat_id: 1 },
        files: {
          document: { path: videoPath, filename: 'archive.bin' },
        },
      });
      const viaFetch = requireCaptured(requests, 1);
      expect(viaFetch.contentLength).toBe(String(viaFetch.rawBody.byteLength));
      expect(rawPartHeaders(viaFetch, 'document')).toContain(
        'name="document"; filename="archive.bin"',
      );
      expect(rawPartHeaders(viaFetch, 'document')).toMatch(
        /content-type:\s*application\/octet-stream\b/i,
      );
      const formFetch = await parseMultipart(viaFetch);
      expect(
        new Uint8Array(await requireFile(formFetch, 'document').arrayBuffer()),
      ).toEqual(videoBytes);

      // Composes directly with sendTelegramMediaGroups.
      const mediaResult = await sendTelegramMediaGroups({
        token: '123456:AAH_disk_stream_secret',
        chatId: -100777,
        apiRoot,
        fetch: transport,
        items: [
          {
            type: 'video',
            media: {
              path: videoPath,
              filename: 'group-clip.mp4',
              contentType: 'video/mp4',
            },
          },
        ],
      });
      expect(mediaResult.messageIds).toEqual([99]);
      const viaGroup = requireCaptured(requests, 2);
      expect(rawPartHeaders(viaGroup, 'video')).toContain(
        'name="video"; filename="group-clip.mp4"',
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test('fails closed before dispatch on invalid or missing disk { path } files without leaking token', async () => {
    const token = '555999:AAH_disk_secret_token';
    let fetchCalls = 0;
    const spyFetch = async () => {
      fetchCalls += 1;
      return Response.json({ ok: true, result: true });
    };
    const dir = await mkdtemp(join(tmpdir(), 'stitchkit-tg-bad-path-'));
    try {
      const existing = join(dir, 'ok.bin');
      const subDir = join(dir, 'folder');
      await writeFile(existing, JPEG_A);
      await mkdir(subDir);

      const callUntyped: (input: unknown) => Promise<unknown> = (input) =>
        Reflect.apply(callTelegramBotApi, undefined, [input]);

      for (const badFile of [
        { path: '', filename: 'a.bin' },
        { path: '   ', filename: 'a.bin' },
        { path: '/tmp/bad\0name.bin', filename: 'a.bin' },
        { path: existing, bytes: JPEG_A, filename: 'both.bin' },
        { path: subDir, filename: 'dir.bin' },
      ]) {
        const error = await callUntyped({
          token,
          method: 'sendDocument',
          files: { document: badFile },
          fetch: spyFetch,
        }).then(
          () => null,
          (thrown: unknown) => thrown,
        );
        expect(error).toBeInstanceOf(TypeError);
        expect(String(error)).not.toContain(token);
      }

      const missingError = await callTelegramBotApi({
        token,
        method: 'sendDocument',
        files: {
          first: { path: existing, filename: 'ok.bin' },
          missing: { path: join(dir, 'does-not-exist.bin'), filename: 'missing.bin' },
        },
        fetch: spyFetch,
      }).then(
        () => null,
        (thrown: unknown) => thrown,
      );
      expect(missingError).toBeInstanceOf(Error);
      expect(missingError).not.toBeInstanceOf(TelegramNotDispatchedError);
      expect(String(missingError)).not.toContain(token);
      expect(fetchCalls).toBe(0);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test('honors per-call responseTimeoutMs (both longer and shorter than transport default) and forwards it through createTelegramApiRoute', async () => {
    const token = '888111:AAH_timeout_secret_token';
    const delayed = await startServer((captured, res) => {
      if (captured.url.endsWith('/getMe')) {
        sendJson(res, 200, { ok: true, result: { id: 1, is_bot: true, username: 'b' } });
        return;
      }
      setTimeout(() => {
        sendJson(res, 200, { ok: true, result: { waited: true } });
      }, 140);
    });
    const silent = await startServer(() => undefined);

    const shortDefaultTransport = createTelegramBotTransport({ responseTimeoutMs: 50 });

    // Default 50 ms fails on a 140 ms server.
    const defaultFailed = await callTelegramBotApi({
      token,
      method: 'getUpdates',
      apiRoot: delayed.apiRoot,
      fetch: shortDefaultTransport,
    }).then(
      () => null,
      (error: unknown) => error,
    );
    expect(defaultFailed).toBeInstanceOf(Error);
    expect(defaultFailed).not.toBeInstanceOf(TelegramNotDispatchedError);
    expect(String(defaultFailed)).not.toContain(token);

    // Per-call responseTimeoutMs extends past the transport default and succeeds.
    const extended = await callTelegramBotApi({
      token,
      method: 'getUpdates',
      params: { timeout: 30 },
      apiRoot: delayed.apiRoot,
      fetch: shortDefaultTransport,
      responseTimeoutMs: 1_500,
    });
    expect(extended).toEqual({ waited: true });

    // createTelegramApiRoute forwards responseTimeoutMs on both call() and callUpdateBound().
    const route = createTelegramApiRoute({
      token,
      localRoot: delayed.apiRoot,
      fetch: shortDefaultTransport,
      probeTimeoutMs: 1_000,
    });
    const routed = await route.call('sendVideo', {
      params: { chat_id: 1 },
      responseTimeoutMs: 1_500,
    });
    expect(routed.result).toEqual({ waited: true });
    const routedUpdate = await route.callUpdateBound('local', 'getUpdates', {
      params: { timeout: 30 },
      responseTimeoutMs: 1_500,
    });
    expect(routedUpdate).toEqual({ waited: true });

    // Per-call responseTimeoutMs shortens a long transport default.
    const longDefaultTransport = createTelegramBotTransport({ responseTimeoutMs: 5_000 });
    const started = performance.now();
    const shortened = await callTelegramBotApi({
      token,
      method: 'sendVideo',
      apiRoot: silent.apiRoot,
      fetch: longDefaultTransport,
      responseTimeoutMs: 50,
    }).then(
      () => null,
      (error: unknown) => error,
    );
    expect(performance.now() - started).toBeLessThan(1_000);
    expect(shortened).toBeInstanceOf(Error);
    expect(shortened).not.toBeInstanceOf(TelegramNotDispatchedError);
    expect(String(shortened)).not.toContain(token);

    // External (non-transport) fetch is also bounded by responseTimeoutMs.
    const externalStarted = performance.now();
    const externalTimedOut = await callTelegramBotApi({
      token,
      method: 'sendVideo',
      responseTimeoutMs: 50,
      fetch: () => new Promise(() => undefined),
    }).then(
      () => null,
      (error: unknown) => error,
    );
    expect(performance.now() - externalStarted).toBeLessThan(1_000);
    expect(String(externalTimedOut)).toContain('timed out after 50 ms');
    expect(String(externalTimedOut)).not.toContain(token);
    expect(classifyTelegramSendFailure(externalTimedOut)).toMatchObject({
      reason: 'unknown',
      retryable: false,
    });

    // Invalid responseTimeoutMs fails fast before dispatch.
    await expect(
      callTelegramBotApi({
        token,
        method: 'getMe',
        responseTimeoutMs: 0,
        fetch: async () => {
          throw new Error('must not dispatch');
        },
      }),
    ).rejects.toThrow(RangeError);
  });
});
