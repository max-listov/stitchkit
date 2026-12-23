/**
 * `redact` masks a secret nobody named — by its shape — and keeps what an
 * error says about itself, so a journal line is safe and still useful.
 */
import { describe, expect, test } from 'bun:test';
import { createJsonLogger, redact } from '../src/entrypoints/observability';
import { redactTelegramBotToken, TelegramBotApiError } from '../src/entrypoints/telegram';

const TOKEN = '123456789:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw';

describe('secrets recognised by their shape', () => {
  test("a bot token keeps the bot's id and loses its secret, everywhere in a string", () => {
    expect(redact(`GET https://api.telegram.org/bot${TOKEN}/getMe and ${TOKEN}`)).toBe(
      'GET https://api.telegram.org/bot123456789:[redacted]/getMe and 123456789:[redacted]',
    );
    expect(redactTelegramBotToken(`/srv/bot-api/${TOKEN}/a ${TOKEN}`)).toBe(
      '/srv/bot-api/123456789:[redacted]/a 123456789:[redacted]',
    );
    // Not a token: too short an id, too short a secret.
    expect(redact('1234:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw 123456:short')).toBe(
      '1234:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw 123456:short',
    );
  });

  test('a password in an address is masked; its user, host and path stay', () => {
    expect(
      redact('postgresql://app:hunter2secret@db.internal:5432/app?sslmode=require'),
    ).toBe('postgresql://app:[redacted]@db.internal:5432/app?sslmode=require');
    expect(redact('see https://example.test/a:b@c')).toBe(
      'see https://example.test/a:b@c',
    );
  });

  test('a query parameter named as a secret is masked, and only its value', () => {
    expect(
      redact(
        'https://x.test/cb?state=ok&access_token=abc123&api-key=k1&key=AIza99&sig=zz#top',
      ),
    ).toBe(
      'https://x.test/cb?state=ok&access_token=[redacted]&api-key=[redacted]&key=[redacted]&sig=[redacted]#top',
    );
    expect(redact('https://x.test/?author=1&tokenizer=bpe')).toBe(
      'https://x.test/?author=1&tokenizer=bpe',
    );
  });

  test('a Bearer credential is masked and the scheme word stays', () => {
    expect(redact('Authorization: Bearer ghp_16C7e42F292c6912E7710c838347Ae178B4a')).toBe(
      'Authorization: Bearer [redacted]',
    );
    expect(redact('authorization: bearer abc123def')).toBe(
      'authorization: bearer [redacted]',
    );
    expect(redact('Bearer aGVsbG8vd29ybGQ+Zm9v==')).toBe('Bearer [redacted]');
    expect(redact('Bearer sk-live-abc')).toBe('Bearer [redacted]');
    // Prose: no digit, inner capital or token punctuation, under 20 characters.
    expect(
      redact(
        'the bearer of bad news; Bearer authentication failed: missing Bearer token',
      ),
    ).toBe('the bearer of bad news; Bearer authentication failed: missing Bearer token');
  });

  test('an sk- provider key is masked whole, in free text and behind Bearer', () => {
    const anthropic = `sk-ant-api03-${'A'.repeat(42)}`;
    const openai = `sk-proj-${'A'.repeat(28)}`;
    expect(redact(`Bearer ${anthropic}`)).toBe('Bearer [redacted]');
    expect(redact(`key=${openai}, next`)).toBe('key=[redacted], next');
    expect(redact('using sk-or-v1-0123456789abcdef0123 now')).toBe(
      'using [redacted] now',
    );
    expect(
      redact(
        'provided: sk-proj-abcdEFGH1234****5678 or-v1-abcd1234 AIzaSyD-XXXXXXXXXXXXXXXXXXXXXXXXXXXX',
      ),
    ).toBe('provided: [redacted] [redacted] [redacted]');
    // Not a key: a locale, a short label, a word that only contains `sk-`.
    expect(redact('sk-SK sk-1 task-0123456789abcdefghijklmn')).toBe(
      'sk-SK sk-1 task-0123456789abcdefghijklmn',
    );
  });

  test('a JSON Web Token is masked whole; a dotted word is not one', () => {
    const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.dGhpcy1pcy1hLXNpZ25hdHVyZQ';
    expect(redact(`cookie id=${jwt}; Path=/`)).toBe('cookie id=[redacted]; Path=/');
    expect(redact('unsigned eyJhbGciOiJub25lIn0.eyJzdWIiOiIxIn0. end')).toBe(
      'unsigned [redacted] end',
    );
    expect(redact('version eyJ.notjson.x and a.b.c')).toBe(
      'version eyJ.notjson.x and a.b.c',
    );
  });

  test('a user with no password in an HTTP address is a credential; other schemes keep it', () => {
    expect(redact('SENTRY_DSN=https://abc123def@o1.ingest.sentry.io/42')).toBe(
      'SENTRY_DSN=https://[redacted]@o1.ingest.sentry.io/42',
    );
    expect(redact('wss://k3y@socket.test/ws')).toBe('wss://[redacted]@socket.test/ws');
    expect(redact('git clone ssh://git@github.com/o/r and postgres://app@db/app')).toBe(
      'git clone ssh://git@github.com/o/r and postgres://app@db/app',
    );
    expect(redact('https://x.test/users?email=a@b.test')).toBe(
      'https://x.test/users?email=a@b.test',
    );
  });

  test('a secret-named value written inside text is masked; the name, spacing and quotes stay', () => {
    expect(redact('login failed password=hunter2 user=bob')).toBe(
      'login failed password=[redacted] user=bob',
    );
    expect(redact('retry with token=abc&page=2')).toBe(
      'retry with token=[redacted]&page=2',
    );
    expect(redact('password: hunter2; apiKey = "k-1"')).toBe(
      'password: [redacted]; apiKey = "[redacted]"',
    );
    expect(redact('{"password":"x","name":"n"}')).toBe(
      '{"password":"[redacted]","name":"n"}',
    );
    expect(redact('SECRET_KEY=abcdef')).toBe('SECRET_KEY=[redacted]');
    // Prose after a bare colon, a benign name and a header's scheme word stay.
    expect(redact('Failed to verify token: jwt expired; author=ann; count=3')).toBe(
      'Failed to verify token: jwt expired; author=ann; count=3',
    );
    expect(redact('Authorization: Bearer abc123def')).toBe(
      'Authorization: Bearer [redacted]',
    );
  });

  test('a GitHub token is masked by its documented prefix, in free text', () => {
    const classic = `ghp_${'A1'.repeat(18)}`;
    const fineGrained = `github_pat_${'B2'.repeat(20)}`;
    expect(redact(`clone failed with ${classic} and ${fineGrained}`)).toBe(
      'clone failed with [redacted] and [redacted]',
    );
    expect(redact('ghp_short gh_x ghx_AAAAAAAAAAAAAAAAAAAAAAAA')).toBe(
      'ghp_short gh_x ghx_AAAAAAAAAAAAAAAAAAAAAAAA',
    );
  });

  test('an error message and its cause carry no inline secret into the journal', () => {
    const lines: string[] = [];
    const log = createJsonLogger({ write: (line) => void lines.push(line) });
    const failure = new Error('connect failed password=hunter2', {
      cause: new Error(`fetch refused token=${'ghp_'}${'C3'.repeat(18)}`),
    });
    log.error('request failed token=abc123', failure);
    expect(lines[0]).not.toContain('hunter2');
    expect(lines[0]).not.toContain('abc123');
    expect(lines[0]).not.toContain('C3C3C3');
    expect(lines[0]).toContain('password=[redacted]');
  });
});

describe('an error in a journal line', () => {
  test("keeps its own fields — Telegram's answer — and names the objects it holds", () => {
    class Context {
      readonly update = { update_id: 1 };
    }
    const error = Object.assign(
      new TelegramBotApiError('sendMessage', {
        error_code: 429,
        description: 'Too Many Requests',
        parameters: { retry_after: 3 },
      }),
      { ctx: new Context(), apiKey: 'sk-live-1', status: 429 },
    );
    expect(redact(error)).toMatchObject({
      _type: 'error',
      name: 'TelegramBotApiError',
      method: 'sendMessage',
      error_code: 429,
      description: 'Too Many Requests',
      parameters: { retry_after: 3 },
      status: 429,
      ctx: '[Context]',
      apiKey: '[redacted]',
    });
  });

  test('an error that refers to itself is written once', () => {
    const error = new Error('loop');
    Object.assign(error, { self: error });
    expect(redact(error)).toMatchObject({ message: 'loop', self: '[circular]' });
  });

  test('the JSON logger writes all of it, masked', () => {
    const lines: string[] = [];
    const log = createJsonLogger({
      write: (line) => void lines.push(line),
      now: () => 0,
    });
    log.error('send failed', {
      err: new TelegramBotApiError('sendMessage', {
        error_code: 403,
        description: 'blocked',
      }),
      url: `https://api.telegram.org/bot${TOKEN}/sendMessage`,
    });
    const line = JSON.parse(lines[0] ?? '{}');
    expect(line.err.error_code).toBe(403);
    expect(line.url).toBe('https://api.telegram.org/bot123456789:[redacted]/sendMessage');
    expect(lines[0]).not.toContain('AAHdqTcv');
  });
});
