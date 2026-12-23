/**
 * A person's «yes» in the terminal, for a call that a local service does not carry out without one
 * (`requireConfirmation` of `stitchkit/local-service`).
 */
import type { ClientFetch } from '../../browser/transport';
import {
  CONFIRMATION_HEADER,
  CONFIRMATION_REQUIRED,
  ConfirmationDetailsSchema,
} from '../../contract/confirmation';
import { isRecord } from '../../internal/typed';
import type { SecretInputStream } from './secret';

/** Options for {@link confirmInTerminal}. */
export interface ConfirmInTerminalOptions {
  /**
   * Shows the reasons and answers whether the person agrees, in the words of the application.
   * Default: a list, and a question that is answered with `yes`; without a terminal the answer is no.
   */
  readonly ask?: (reasons: readonly string[], signal: AbortSignal) => Promise<boolean>;
  /** Where the default question reads the answer. Default `process.stdin`. */
  readonly input?: SecretInputStream;
  /** Where it is written. Default standard error, so the output of the command stays clean. */
  readonly output?: (text: string) => void;
}

/** A reason may hold a name another program chose, and with it signs that rewrite a terminal. */
const plain = (text: string) => text.replace(/\p{C}/gu, ' ');

async function reasonsOf(response: Response): Promise<readonly string[] | undefined> {
  if (response.status !== 409) return undefined;
  const body: unknown = await response
    .clone()
    .json()
    .catch(() => undefined);
  if (!isRecord(body) || !isRecord(body.error)) return undefined;
  if (body.error.code !== CONFIRMATION_REQUIRED) return undefined;
  return ConfirmationDetailsSchema.safeParse(body.error.details).data?.reasons;
}

/** One typed line, or `undefined` when the input or the call ended before it. */
function readLine(
  input: SecretInputStream,
  signal: AbortSignal,
): Promise<string | undefined> {
  return new Promise((resolve) => {
    const decoder = new TextDecoder();
    let typed = '';
    const finish = (line: string | undefined) => {
      input.off('data', take);
      input.off('end', stop);
      input.off('close', stop);
      input.off('error', stop);
      signal.removeEventListener('abort', stop);
      input.pause();
      resolve(line);
    };
    const stop = () => finish(undefined);
    const take = (chunk: Uint8Array | string) => {
      typed +=
        typeof chunk === 'string' ? chunk : decoder.decode(chunk, { stream: true });
      const end = typed.indexOf('\n');
      if (end !== -1) finish(typed.slice(0, end));
    };
    input.on('data', take);
    input.on('end', stop);
    input.on('close', stop);
    input.on('error', stop);
    signal.addEventListener('abort', stop, { once: true });
    if (signal.aborted) stop();
    else input.resume();
  });
}

/**
 * Wraps the `fetch` of a CLI's client. When the service answers that a person has to confirm, it
 * shows the reasons, asks, and sends the same call again with the confirmation. Without a terminal
 * nobody is asked, and the refusal is the answer: a program cannot confirm.
 */
export function confirmInTerminal(
  fetch: ClientFetch,
  options: ConfirmInTerminalOptions = {},
): ClientFetch {
  const input: SecretInputStream = options.input ?? process.stdin;
  const { output } = options;
  const write = output ?? ((text: string) => void process.stderr.write(text));
  /** Somebody has to see the question and be able to answer it. */
  const isAttended = () =>
    input.isTTY === true && (output !== undefined || process.stderr.isTTY);

  async function askHere(
    reasons: readonly string[],
    signal: AbortSignal,
  ): Promise<boolean> {
    if (!isAttended()) return false;
    write('This needs your confirmation:\n');
    for (const reason of reasons) write(`  • ${plain(reason)}\n`);
    write('Type yes to go on: ');
    return (await readLine(input, signal))?.trim().toLowerCase() === 'yes';
  }
  const ask = options.ask ?? askHere;

  return async (target, init) => {
    const request = new Request(target, init);
    // The first call reads the body, and the second one needs it again.
    const again = request.clone();
    const response = await fetch(request);
    const reasons = await reasonsOf(response);
    if (!reasons || !(await ask(reasons, request.signal))) return response;
    await response.body?.cancel();
    const headers = new Headers(again.headers);
    headers.set(CONFIRMATION_HEADER, 'yes');
    return fetch(new Request(again, { headers }));
  };
}
