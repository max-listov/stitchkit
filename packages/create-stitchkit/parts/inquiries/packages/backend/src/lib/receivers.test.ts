import { afterAll, describe, expect, test } from 'bun:test';
import { createServer } from 'node:net';
import type { Inquiry } from '@app/shared';
import { createReceiver } from './receivers';

const inquiry: Inquiry = {
  id: '01a2af9f-ad04-7024-a786-12d6ceb1ee63',
  createdAt: '2026-01-01T10:00:00.000Z',
  name: 'Ada',
  contact: 'ada@example.com',
  message: 'Two tables, please.\n.\nThank you',
  notice: 'waiting',
  noticeError: null,
};

const calls: { path: string; key: string | null; body: unknown }[] = [];
let status = 200;
const web = Bun.serve({
  port: 0,
  hostname: '127.0.0.1',
  async fetch(request) {
    calls.push({
      path: new URL(request.url).pathname,
      key: request.headers.get('idempotency-key'),
      body: await request.json(),
    });
    return Response.json(
      status === 200
        ? { ok: true, result: {} }
        : { ok: false, error_code: status, description: 'Unauthorized' },
      { status },
    );
  },
});

/** As much of a mail server as one letter needs. */
const letters: string[] = [];
const mail = createServer((socket) => {
  let letter: string | undefined;
  socket.setEncoding('utf8');
  socket.write('220 mail.example\r\n');
  socket.on('data', (chunk: string) => {
    if (letter !== undefined) {
      letter += chunk;
      if (!letter.endsWith('\r\n.\r\n')) return;
      letters.push(letter);
      letter = undefined;
      socket.write('250 taken\r\n');
      return;
    }
    if (chunk.startsWith('DATA')) letter = '';
    if (chunk.startsWith('QUIT')) socket.end('221 bye\r\n');
    else socket.write(chunk.startsWith('DATA') ? '354 go on\r\n' : '250 ok\r\n');
  });
});
await new Promise<void>((resolve) => mail.listen(0, '127.0.0.1', resolve));
const address = mail.address();
const mailPort = typeof address === 'object' && address ? address.port : 0;

afterAll(async () => {
  mail.close();
  await web.stop(true);
});

describe('who is told about an inquiry', () => {
  test('a Telegram chat', async () => {
    const send = createReceiver(
      `telegram://123456:secret@-100200300?api=http://127.0.0.1:${web.port}`,
    );
    await send(inquiry);
    expect(calls.at(-1)).toMatchObject({
      path: '/bot123456:secret/sendMessage',
      body: { chat_id: '-100200300', text: expect.stringContaining('Two tables') },
    });
  });

  test('an address of your own, with a key it can tell a repeat by', async () => {
    await createReceiver(`http://127.0.0.1:${web.port}/new`)(inquiry);
    expect(calls.at(-1)).toMatchObject({
      path: '/new',
      key: inquiry.id,
      body: { id: inquiry.id, name: 'Ada', contact: 'ada@example.com' },
    });
  });

  test('a mailbox', async () => {
    await createReceiver(
      `smtp://127.0.0.1:${mailPort}?from=site@example.com&to=owner@example.com`,
    )(inquiry);
    expect(letters).toHaveLength(1);
    expect(letters[0]).toContain('To: owner@example.com');
    expect(letters[0]).toContain('Subject: New inquiry from Ada');
    expect(letters[0]).toContain('Thank you');
  });

  test('a refusal is thrown, and it does not carry the token', async () => {
    status = 401;
    const failures = await Promise.all(
      [
        `telegram://123456:secret@-1?api=http://127.0.0.1:${web.port}`,
        `http://127.0.0.1:${web.port}/new`,
      ].map((receiver) =>
        createReceiver(receiver)(inquiry).then(
          () => 'nothing',
          (error: unknown) => String(error),
        ),
      ),
    );
    status = 200;
    expect(failures[0]).toContain('401 Unauthorized');
    expect(failures[1]).toContain('answered 401');
    expect(failures.join()).not.toContain('secret');
  });

  test('a password is not sent in the open to another machine', () => {
    expect(() => createReceiver('http://hook.example/new')).toThrow('https://');
    expect(() => createReceiver('smtps://mail.example')).toThrow('?from=');
  });
});
