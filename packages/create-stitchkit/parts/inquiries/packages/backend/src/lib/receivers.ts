import type { Inquiry } from '@app/shared';
import nodemailer from 'nodemailer';
import { isLoopbackAddress } from 'stitchkit/server';
import { callTelegramBotApi } from 'stitchkit/telegram';

/** Tells the owner about one inquiry, or throws the reason why not. */
export type Receiver = (inquiry: Inquiry) => Promise<void>;

/** One try never takes longer: the next inquiry waits behind it. */
const PATIENCE_MS = 15_000;

/** What the owner reads. Change it here for all receivers at once. */
function noticeText({ name, contact, message }: Inquiry): string {
  return `New inquiry\n\n${name}\n${contact}\n\n${message}`;
}

function isThisMachine(host: string): boolean {
  return host === 'localhost' || isLoopbackAddress(host);
}

/** `telegram://<bot token>@<number of the chat or name of the channel>`; `?api=` names a Bot API server of your own. */
function telegram(url: URL): Receiver {
  const token = `${url.username}:${url.password}`;
  const chat = /^-?\d+$/.test(url.hostname) ? url.hostname : `@${url.hostname}`;
  const apiRoot = url.searchParams.get('api');
  return async (inquiry) => {
    await callTelegramBotApi({
      token,
      method: 'sendMessage',
      params: { chat_id: chat, text: noticeText(inquiry) },
      signal: AbortSignal.timeout(PATIENCE_MS),
      ...(apiRoot && { apiRoot }),
    });
  };
}

/** `smtps://<user>:<password>@<server>?from=<address>&to=<address>`. */
function mail(url: URL): Receiver {
  const [from, to] = [url.searchParams.get('from'), url.searchParams.get('to')];
  if (!from || !to) throw new Error('NOTIFY_URL for mail needs ?from= and &to=.');
  const server = new URL(url);
  server.search = '';
  const transport = nodemailer.createTransport({
    url: server.href,
    connectionTimeout: PATIENCE_MS,
    greetingTimeout: PATIENCE_MS,
    socketTimeout: PATIENCE_MS,
    // The password never travels in the open, except to a mail server on this machine.
    requireTLS: !isThisMachine(url.hostname),
  });
  return async (inquiry) => {
    await transport.sendMail({
      from,
      to,
      subject: `New inquiry from ${inquiry.name}`,
      text: noticeText(inquiry),
      // Mail programs show a letter with a known id once.
      messageId: `<${inquiry.id}@inquiries>`,
    });
  };
}

/** An address of your own gets the inquiry as JSON, and its `id` as `Idempotency-Key`. */
function web(url: URL): Receiver {
  if (url.protocol === 'http:' && !isThisMachine(url.hostname))
    throw new Error('NOTIFY_URL needs https:// for a server that is not this machine.');
  return async (inquiry) => {
    const { id, createdAt, name, contact, message } = inquiry;
    const answer = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'idempotency-key': id },
      body: JSON.stringify({ id, createdAt, name, contact, message }),
      redirect: 'error',
      signal: AbortSignal.timeout(PATIENCE_MS),
    });
    await answer.body?.cancel();
    if (!answer.ok) throw new Error(`The address answered ${answer.status}`);
  };
}

export function createReceiver(address: string): Receiver {
  const url = new URL(address);
  if (url.protocol === 'telegram:') return telegram(url);
  if (url.protocol.startsWith('smtp')) return mail(url);
  return web(url);
}
