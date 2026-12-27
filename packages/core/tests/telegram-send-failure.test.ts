/**
 * Guard: a refused send says whether to retry *this send* and whether to keep
 * addressing *this recipient* — two questions, two answers.
 *
 * Two consuming applications share a broadcast subsystem, three of its files
 * byte-identical, and inside it one list of substrings doing both jobs at once.
 * The cases below are the ones that list gets wrong or cannot express.
 */
import { describe, expect, test } from 'bun:test';
import {
  classifyTelegramSendFailure,
  TELEGRAM_SEND_FAILURE_REASONS,
  type TelegramSendFailureReason,
} from '../src/entrypoints/telegram';

/** A grammY error, in the shape it is thrown: code, prose and parameters. */
function botApiError(
  error_code: number,
  description: string,
  parameters?: Record<string, number>,
): Error {
  const error = new Error(
    `Call to 'sendMessage' failed! (${error_code}: ${description})`,
  );
  return Object.assign(error, {
    error_code,
    description,
    ...(parameters && { parameters }),
  });
}

describe('a refused Telegram send is classified', () => {
  test('the four recipient refusals keep their own names', () => {
    // Each implies a different next move, which is why they are not one member:
    // a deactivated account can be closed, a block can be lifted, an unstarted
    // chat needs an invitation, and an unknown chat is usually our bad id.
    const cases = [
      [botApiError(403, 'Forbidden: bot was blocked by the user'), 'blocked-by-user'],
      [botApiError(403, 'Forbidden: user is deactivated'), 'user-deactivated'],
      [botApiError(400, 'Bad Request: chat not found'), 'chat-not-found'],
      [
        botApiError(403, "Forbidden: bot can't initiate conversation with a user"),
        'not-started',
      ],
    ] as const;
    for (const [error, reason] of cases) {
      const failure = classifyTelegramSendFailure(error);
      expect(failure.reason).toBe(reason);
      expect(failure.recipientUnreachable).toBe(true);
      expect(failure.retryable).toBe(false);
      expect(failure.evidence).toBe('description');
    }
  });

  test('a bot-to-bot refusal is permanent but does not accuse the recipient', () => {
    // Telegram disables bot-to-bot messaging when either bot has not enabled
    // its Bot to Bot setting. The refusal is final for this send, but the
    // missing setting may be ours, so the recipient stays addressable.
    const failure = classifyTelegramSendFailure(
      botApiError(400, 'Bad Request: USER_BOT_TO_BOT_DISABLED'),
    );
    expect(failure).toMatchObject({
      reason: 'bot-to-bot-disabled',
      retryable: false,
      recipientUnreachable: false,
      evidence: 'description',
    });
  });

  test('missing and closed forum topics carry their own reasons without marking the chat unreachable', () => {
    for (const description of [
      'Bad Request: message thread not found',
      'Bad Request: TOPIC_DELETED',
      'Bad Request: TOPIC_ID_INVALID',
    ]) {
      expect(classifyTelegramSendFailure(botApiError(400, description))).toMatchObject({
        reason: 'thread-not-found',
        status: 400,
        retryable: false,
        recipientUnreachable: false,
        evidence: 'description',
      });
    }
    for (const description of [
      'Bad Request: TOPIC_CLOSED',
      'Bad Request: forum topic is closed',
    ]) {
      expect(classifyTelegramSendFailure(botApiError(400, description))).toMatchObject({
        reason: 'topic-closed',
        status: 400,
        retryable: false,
        recipientUnreachable: false,
        evidence: 'description',
      });
    }
  });

  test('a description field on an Error is read, and a cyclic Error does not throw', () => {
    const error = Object.assign(new Error('Call failed'), {
      error_code: 400,
      description: 'Bad Request: USER_BOT_TO_BOT_DISABLED',
    });
    expect(classifyTelegramSendFailure(error).reason).toBe('bot-to-bot-disabled');
    expect(
      classifyTelegramSendFailure({ error_code: 400, description: 'BOT_TO_BOT_DISABLED' })
        .reason,
    ).toBe('bot-to-bot-disabled');

    const cyclic = new Error('loop');
    cyclic.cause = cyclic;
    expect(classifyTelegramSendFailure(cyclic).reason).toBe('unknown');
  });

  test('an ordinary 400 and a network failure stay unknown; 5xx is not a recipient verdict', () => {
    const ordinary = classifyTelegramSendFailure(
      botApiError(400, 'Bad Request: something else'),
    );
    expect(ordinary.reason).toBe('unknown');
    expect(ordinary.recipientUnreachable).toBe(false);

    const network = classifyTelegramSendFailure(new TypeError('fetch failed'));
    expect(network.reason).toBe('unknown');
    expect(network.recipientUnreachable).toBe(false);

    const server = classifyTelegramSendFailure(botApiError(502, 'Bad Gateway'));
    expect(server.reason).toBe('server-error');
    expect(server.recipientUnreachable).toBe(false);
  });

  test('a rate limit stops this send and implicates nobody', () => {
    const failure = classifyTelegramSendFailure(
      botApiError(429, 'Too Many Requests: retry after 30', { retry_after: 30 }),
    );
    expect(failure.reason).toBe('rate-limited');
    expect(failure.retryAfterSeconds).toBe(30);
    expect(failure.retryable).toBe(true);
    expect(failure.recipientUnreachable).toBe(false);
    // Telegram's own structured field, not our reading of its sentence.
    expect(failure.evidence).toBe('parameters');
  });

  test('a wait Telegram did not state is absent, never invented', () => {
    const failure = classifyTelegramSendFailure(botApiError(429, 'Too Many Requests'));
    expect(failure.reason).toBe('rate-limited');
    expect(failure.retryAfterSeconds).toBeUndefined();
    expect(failure.retryable).toBe(true);
    expect(failure.evidence).toBe('description');
  });

  test('our broken payload does not cost us the recipient', () => {
    // The case a substring list cannot express: nothing is wrong with the user,
    // and a sender that counts this as a delivery failure blacklists someone
    // over its own markdown.
    for (const description of [
      "Bad Request: can't parse entities: unexpected end tag",
      'Bad Request: message is too long',
    ]) {
      const failure = classifyTelegramSendFailure(botApiError(400, description));
      expect(failure.reason).toBe('message-invalid');
      expect(failure.recipientUnreachable).toBe(false);
      expect(failure.retryable).toBe(false);
    }
  });

  test('Telegram faltering is retryable and says nothing about the recipient', () => {
    const failure = classifyTelegramSendFailure(botApiError(502, 'Bad Gateway'));
    expect(failure.reason).toBe('server-error');
    expect(failure.retryable).toBe(true);
    expect(failure.recipientUnreachable).toBe(false);
    expect(failure.evidence).toBe('status');
  });

  test('an unrecognised refusal never marks a recipient unreachable', () => {
    // Dropping a working subscriber forever is far more expensive than one
    // wasted send, so the guess goes the other way.
    const failure = classifyTelegramSendFailure(new Error('socket hang up'));
    expect(failure.reason).toBe('unknown');
    expect(failure.recipientUnreachable).toBe(false);
    expect(failure.retryable).toBe(false);
    expect(failure.evidence).toBe('none');
  });

  test('a raw Bot API body classifies the same as a thrown error', () => {
    // Not every caller goes through a bot library; some read the response.
    const failure = classifyTelegramSendFailure({
      ok: false,
      error_code: 403,
      description: 'Forbidden: bot was blocked by the user',
    });
    expect(failure.reason).toBe('blocked-by-user');
    expect(failure.status).toBe(403);

    // And a failure wrapped one level down is still found.
    const wrapped = classifyTelegramSendFailure({
      cause: { error_code: 429, parameters: { retry_after: 7 } },
    });
    expect(wrapped.reason).toBe('rate-limited');
    expect(wrapped.retryAfterSeconds).toBe(7);
  });

  test('it never throws, whatever it is handed', () => {
    for (const value of [undefined, null, 0, '', [], { nothing: true }, new Error()]) {
      const failure = classifyTelegramSendFailure(value);
      expect(failure.reason).toBe('unknown');
      expect(failure.recipientUnreachable).toBe(false);
    }
    // A cycle must not become a stack overflow inside error handling.
    const cyclic: Record<string, unknown> = { error_code: 999 };
    cyclic.cause = cyclic;
    expect(classifyTelegramSendFailure(cyclic).reason).toBe('unknown');
  });

  test('ignores negative retry_after and reads nested response descriptions on Error instances', () => {
    const neg = classifyTelegramSendFailure({
      error_code: 429,
      parameters: { retry_after: -5 },
    });
    expect(neg.reason).toBe('rate-limited');
    expect(neg.retryAfterSeconds).toBeUndefined();

    const wrappedError = Object.assign(new Error('HTTP 403'), {
      response: {
        error_code: 403,
        description: 'Forbidden: bot was blocked by the user',
      },
    });
    const classified = classifyTelegramSendFailure(wrappedError);
    expect(classified.reason).toBe('blocked-by-user');
    expect(classified.status).toBe(403);
    expect(classified.recipientUnreachable).toBe(true);
  });
});

describe('the reasons as a list', () => {
  test('names every reason once, and a consumer table over them is exhaustive by type', () => {
    // A release that adds a reason fails to compile here until the table has it.
    const codes: Readonly<Record<TelegramSendFailureReason, string>> = {
      'blocked-by-user': 'E_BLOCKED',
      'user-deactivated': 'E_GONE',
      'chat-not-found': 'E_CHAT',
      'not-started': 'E_START',
      'bot-to-bot-disabled': 'E_BOT_TO_BOT',
      'thread-not-found': 'E_THREAD_GONE',
      'topic-closed': 'E_TOPIC_CLOSED',
      'rate-limited': 'E_LIMIT',
      'message-invalid': 'E_MESSAGE',
      'server-error': 'E_TELEGRAM',
      'not-dispatched': 'E_NOT_SENT',
      unknown: 'E_UNKNOWN',
    };
    expect(Object.keys(codes).sort()).toEqual([...TELEGRAM_SEND_FAILURE_REASONS].sort());
    expect(new Set(TELEGRAM_SEND_FAILURE_REASONS).size).toBe(
      TELEGRAM_SEND_FAILURE_REASONS.length,
    );
    expect(
      classifyTelegramSendFailure({
        error_code: 403,
        description: 'Forbidden: bot was blocked by the user',
      }),
    ).toMatchObject({
      reason: 'blocked-by-user',
      retryable: false,
      recipientUnreachable: true,
    });
  });
});
