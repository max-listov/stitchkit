import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import {
  callTelegramBotApi,
  createTelegramBotTransport,
  telegramOutboundBudget,
} from 'stitchkit/telegram';
import { listenFetchable } from './listen-fetchable.mjs';

const jpegA = new Uint8Array([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0xff, 0xd9,
]);
const jpegB = new Uint8Array([
  0xff, 0xd8, 0xff, 0xe1, 0x00, 0x08, 0x45, 0x78, 0x69, 0x66, 0xff, 0xd9,
]);
const requests = [];

function rawPartHeaders(captured, partName) {
  const match = /boundary=([^\s;]+)/i.exec(captured.contentType);
  assert.ok(match?.[1], `missing boundary in ${captured.contentType}`);
  const boundary = match[1].replace(/^"|"$/g, '');
  for (const part of captured.rawBody.toString('latin1').split(`--${boundary}`)) {
    const splitAt = part.indexOf('\r\n\r\n');
    if (splitAt < 0) continue;
    const headers = part.slice(0, splitAt);
    if (headers.includes(`name="${partName}"`)) return headers;
  }
  assert.fail(`missing part ${partName}`);
}

const server = createServer((req, res) => {
  const chunks = [];
  req.on('data', (chunk) => chunks.push(chunk));
  req.on('end', () => {
    const rawBody = Buffer.concat(chunks);
    requests.push({
      url: req.url ?? '',
      contentType: req.headers['content-type'] ?? '',
      rawBody,
    });
    const body = JSON.stringify({ ok: true, result: { message_id: requests.length } });
    res.writeHead(200, {
      'content-type': 'application/json',
      'content-length': Buffer.byteLength(body),
    });
    res.end(body);
  });
});

const port = await listenFetchable(server);
const apiRoot = `http://127.0.0.1:${port}`;
const transport = createTelegramBotTransport();
let now = 0;
const budget = telegramOutboundBudget({
  token: `packed-multipart-${crypto.randomUUID()}`,
  messagesPerSecond: 24,
  now: () => now,
  sleep: async (milliseconds) => {
    await Promise.resolve();
    now += milliseconds;
  },
});

try {
  const single = await budget.run('sendPhoto', { chat_id: 7 }, undefined, () =>
    callTelegramBotApi({
      token: '1:packed-secret',
      method: 'sendPhoto',
      apiRoot,
      fetch: transport,
      params: {
        chat_id: 7,
        caption: 'Single photo',
        reply_markup: { inline_keyboard: [] },
      },
      files: { photo: new Blob([jpegA], { type: 'image/jpeg' }) },
    }),
  );
  assert.deepEqual(single, { message_id: 1 });

  const albumParams = {
    chat_id: 7,
    media: [
      { type: 'photo', media: 'attach://photo0', caption: 'Album' },
      { type: 'photo', media: 'attach://photo1' },
    ],
  };
  const album = await budget.run('sendMediaGroup', albumParams, undefined, () =>
    callTelegramBotApi({
      token: '1:packed-secret',
      method: 'sendMediaGroup',
      apiRoot,
      fetch: transport,
      params: albumParams,
      files: {
        photo0: { bytes: jpegA, filename: '0.jpg', contentType: 'image/jpeg' },
        photo1: { bytes: jpegB, filename: '1.jpg' },
      },
    }),
  );
  assert.deepEqual(album, { message_id: 2 });
  assert.equal(budget.stats().messages, 3);

  const [first, second] = requests;
  assert.match(first.contentType, /^multipart\/form-data;\s*boundary=/i);
  const singleHeaders = rawPartHeaders(first, 'photo');
  assert.ok(singleHeaders.includes('name="photo"; filename="blob"'));
  assert.match(singleHeaders, /content-type:\s*image\/jpeg\b/i);
  const singleForm = await new Response(new Uint8Array(first.rawBody), {
    headers: { 'content-type': first.contentType },
  }).formData();
  const singlePhoto = singleForm.get('photo');
  assert.ok(singlePhoto instanceof File);
  assert.deepEqual(new Uint8Array(await singlePhoto.arrayBuffer()), jpegA);

  assert.match(second.contentType, /^multipart\/form-data;\s*boundary=/i);
  const p0Headers = rawPartHeaders(second, 'photo0');
  assert.ok(p0Headers.includes('name="photo0"; filename="0.jpg"'));
  assert.match(p0Headers, /content-type:\s*image\/jpeg\b/i);
  const p1Headers = rawPartHeaders(second, 'photo1');
  assert.ok(p1Headers.includes('name="photo1"; filename="1.jpg"'));
  assert.match(p1Headers, /content-type:\s*application\/octet-stream\b/i);
  const parsed = await new Response(new Uint8Array(second.rawBody), {
    headers: { 'content-type': second.contentType },
  }).formData();
  assert.deepEqual(JSON.parse(String(parsed.get('media'))), albumParams.media);
  const p0 = parsed.get('photo0');
  const p1 = parsed.get('photo1');
  assert.ok(p0 instanceof File);
  assert.ok(p1 instanceof File);
  assert.deepEqual(new Uint8Array(await p0.arrayBuffer()), jpegA);
  assert.deepEqual(new Uint8Array(await p1.arrayBuffer()), jpegB);

  console.log('packed telegram bot api multipart: ok');
} finally {
  await new Promise((resolve) => server.close(resolve));
}
