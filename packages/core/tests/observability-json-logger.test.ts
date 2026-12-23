import { describe, expect, spyOn, test } from 'bun:test';
import { stripVTControlCharacters } from 'node:util';
import { createBoundedLogger } from '../src/observability/bounded-logger';
import {
  createJsonLogger,
  JSON_LOG_LEVELS,
  type JsonLoggerOptions,
} from '../src/observability/json-logger';

/*
 * The journal line is a contract with whatever reads it: a supervisor that
 * treats `"level":50` as an error, a developer piping it through pino-pretty,
 * and an operator who needs the cause of a startup failure without
 * reproducing it by hand.
 */

function capture(options: Omit<JsonLoggerOptions, 'write' | 'stderrFrom'> = {}) {
  const lines: string[] = [];
  const logger = createJsonLogger({
    now: () => 1_700_000_000_000,
    write: (line) => lines.push(line),
    ...options,
  });
  return { logger, lines, records: () => lines.map((line) => JSON.parse(line)) };
}

describe('createJsonLogger', () => {
  test('one JSON object per line in pino shape: numeric level, epoch time, msg', () => {
    const { logger, lines, records } = capture({ fields: { service: 'bot' } });
    logger.info('polling started', { username: 'fixture_bot' });
    expect(lines).toHaveLength(1);
    expect(lines[0]).not.toContain('\n');
    expect(records()[0]).toEqual({
      level: 30,
      time: 1_700_000_000_000,
      msg: 'polling started',
      service: 'bot',
      username: 'fixture_bot',
    });
    expect(JSON_LOG_LEVELS).toEqual({ debug: 20, info: 30, warn: 40, error: 50 });
  });

  test('an Error in any field is written with its name, message, stack and cause', () => {
    const { logger, records } = capture();
    const cause = new TypeError('socket closed');
    const failure = new Error('startup failed', { cause });
    logger.error('Application startup failed', {
      error: failure,
      nested: { err: new RangeError('bad port') },
    });
    const [record] = records();
    expect(record.level).toBe(50);
    expect(record.error).toMatchObject({ name: 'Error', message: 'startup failed' });
    expect(record.error.stack).toContain('startup failed');
    expect(record.error.cause).toMatchObject({
      name: 'TypeError',
      message: 'socket closed',
    });
    expect(record.nested.err).toMatchObject({ name: 'RangeError', message: 'bad port' });
  });

  test('a nested AggregateError keeps each failure and only marks ancestor cycles', () => {
    const { logger, records } = capture();
    const cause = Object.assign(new Error('connect failed'), { code: 'ECONNREFUSED' });
    const aggregate = new AggregateError([cause, cause], 'all addresses failed', {
      cause,
    });
    expect(Object.keys(aggregate)).not.toContain('errors');
    logger.error('failure', new Error('request failed', { cause: aggregate }));
    const [record] = records();
    const failure = { message: 'connect failed', code: 'ECONNREFUSED' };
    expect(record.err.cause).toMatchObject({
      cause: failure,
      errors: [failure, failure],
    });
  });

  test('a cause loop stops at the first back edge, including through errors', () => {
    const { logger, records } = capture();
    const loop = new Error('loop');
    Object.defineProperty(loop, 'cause', { value: loop });
    const nested = new Error('nested');
    const group = new AggregateError([nested], 'failure');
    nested.cause = group;
    logger.error('failure', { loop, group });
    const [record] = records();
    expect(record.loop.cause).toBe('[circular]');
    expect(record.group.errors[0].cause).toBe('[circular]');
  });

  test('aggregate members respect redaction, depth and collection bounds', () => {
    const { logger, lines, records } = capture({
      sensitiveValues: ['hidden-text'],
      redact: { paths: ['err.errors.0.detail'] },
      bounds: { collectionLength: 2, depth: 5 },
    });
    const cause = Object.assign(new Error('failed hidden-text'), {
      detail: 'hidden-detail',
      password: 'hidden-password',
      nested: { value: 'too-deep' },
    });
    logger.error('failure', new AggregateError([cause, 'hidden-text', 'omitted']));
    expect(records()[0].err.errors).toMatchObject([
      {
        message: 'failed [redacted]',
        password: '[redacted]',
        detail: '[redacted]',
        nested: { value: '[max depth]' },
      },
      '[redacted]',
      '[truncated 1 items]',
    ]);
    expect(lines[0]).not.toMatch(/hidden-|too-deep|omitted/);
  });

  test('pretty prints each aggregate member with its own escaped stack and fields', () => {
    const { logger, lines } = capture({ format: 'pretty' });
    const cause = Object.assign(new TypeError('bad input\x1b[2J'), { code: 'EBADINPUT' });
    logger.error('failure', new AggregateError([cause, 42], 'group'));
    const plain = stripVTControlCharacters(lines[0] ?? '');
    expect(plain).toContain('      errors:\n        [0]: TypeError: bad input\\x1b[2J');
    expect(plain).toContain('          code: EBADINPUT');
    expect(plain).toContain('        [1]: 42');
  });

  test('a call cannot rewrite the contract fields', () => {
    const { logger, records } = capture();
    logger.error('real', { level: 30, msg: 'fake', time: 1 });
    expect(records()[0]).toMatchObject({
      level: 50,
      msg: 'real',
      time: 1_700_000_000_000,
    });
  });

  test('secrets are masked, including a pattern the application names', () => {
    const token = '123456789:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw';
    const { logger, lines } = capture({ sensitiveUrlPatterns: [/\d{6,}:[\w-]{30,}/] });
    logger.warn(`request to https://api.telegram.org/bot${token}/getMe failed`, {
      password: 'hunter2',
      error: new Error(`fetch https://api.telegram.org/bot${token}/getUpdates`),
    });
    expect(lines[0]).not.toContain(token);
    expect(lines[0]).not.toContain('hunter2');
  });

  test('lines below the level are not written', () => {
    const { logger, lines } = capture({ level: 'warn' });
    logger.debug('noise');
    logger.info('noise');
    logger.warn('kept');
    expect(lines.map((line) => JSON.parse(line).msg)).toEqual(['kept']);
  });

  test('an Error passed as the data itself is written under err with its name, message, stack and cause', () => {
    const { logger, records, lines } = capture();
    const token = '123456789:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw';
    let caught: unknown;
    try {
      throw new Error(`fetch https://api.telegram.org/bot${token}/getMe failed`, {
        cause: new TypeError('socket closed'),
      });
    } catch (error) {
      caught = error;
    }
    logger.error('Application startup failed', caught);
    logger.warn('thrown without an Error', 'plain text');
    const [failure, plain] = records();
    expect(failure).toMatchObject({ level: 50, msg: 'Application startup failed' });
    expect(failure.err).toMatchObject({ _type: 'error', name: 'Error' });
    expect(failure.err.message).toContain('failed');
    expect(failure.err.stack).toContain('failed');
    expect(failure.err.cause).toMatchObject({
      name: 'TypeError',
      message: 'socket closed',
    });
    expect(lines[0]).not.toContain(token);
    expect(plain).toMatchObject({ level: 40, value: 'plain text' });
  });

  test('createBoundedLogger hands its sink an Error given as data under err, bounded and masked', () => {
    const seen: Array<Record<string, unknown> | undefined> = [];
    const bounded = createBoundedLogger({
      sink: {
        info: () => undefined,
        warn: () => undefined,
        debug: () => undefined,
        error: (_message, data) => void seen.push(data),
      },
      bounds: { stringLength: 64 },
    });
    const error = Object.assign(new Error('x'.repeat(200)), { password: 'hunter2' });
    bounded.error('failed', error);
    expect(seen[0]?.err).toMatchObject({
      _type: 'error',
      name: 'Error',
      password: '[redacted]',
    });
    expect(JSON.stringify(seen[0])).not.toContain('x'.repeat(65));
  });

  test("format 'pretty' renders the same record: time, level label, message, fields and the error stack", () => {
    const { logger, lines } = capture({ format: 'pretty', fields: { service: 'bot' } });
    const failure = new Error('startup failed', {
      cause: new TypeError('socket closed'),
    });
    logger.error('Application startup failed', failure);
    logger.info('polling started', { username: 'fixture_bot', password: 'hunter2' });
    const [error, info] = lines;
    expect(error).toContain('\x1b[31mERROR');
    const plain = (text = '') => stripVTControlCharacters(text);
    const local = new Date(1_700_000_000_000);
    const clock = `${String(local.getHours()).padStart(2, '0')}:${String(local.getMinutes()).padStart(2, '0')}`;
    expect(plain(error).split('\n')[0]).toBe(
      `${clock}:${String(local.getSeconds()).padStart(2, '0')}.000 ERROR Application startup failed`,
    );
    expect(plain(error)).toContain('    service: bot');
    expect(plain(error)).toContain('    err: Error: startup failed');
    expect(plain(error)).toMatch(/\n {6}at .*observability-json-logger\.test\.ts/);
    expect(plain(error)).toContain('      cause: TypeError: socket closed');
    expect(plain(info)).toContain(' INFO polling started');
    expect(plain(info)).toContain('    username: fixture_bot');
    expect(plain(info)).not.toContain('hunter2');
    expect(() => JSON.parse(plain(info))).toThrow();
  });

  test("format 'pretty' escapes control sequences a logged value carries; its own colours stay", () => {
    const { logger, lines } = capture({ format: 'pretty' });
    const osc = '\x1b]0;pwned\x07';
    const csi = '\x1b[2J\x1b[H';
    logger.error(`login ${osc}`, {
      [`k${csi}`]: `v${csi}\nsecond\tline\x00`,
      err: new Error(`boom ${osc}`),
    });
    const [line = ''] = lines;
    expect(line).toContain('\x1b[31mERROR\x1b[0m');
    expect(line).not.toContain(osc);
    expect(line).not.toContain(csi);
    expect(line).not.toContain('\x00');
    expect(line).toContain('login \\x1b]0;pwned\\x07');
    expect(line).toContain('k\\x1b[2J\\x1b[H');
    expect(line).toContain('v\\x1b[2J\\x1b[H');
    expect(line).toContain('second\tline\\x00');
    expect(line).toContain('Error: boom \\x1b]0;pwned\\x07');
  });

  test('stderrFrom sends error lines to standard error and the rest to standard output', () => {
    const out = spyOn(process.stdout, 'write').mockImplementation(() => true);
    const err = spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      const split = createJsonLogger({ stderrFrom: 'error', now: () => 1 });
      split.info('served');
      split.error('failed');
      const single = createJsonLogger({ now: () => 1 });
      single.error('also failed');
      const written = (spy: typeof out) => spy.mock.calls.map(([chunk]) => String(chunk));
      expect(written(out)).toEqual([
        '{"level":30,"time":1,"msg":"served"}\n',
        '{"level":50,"time":1,"msg":"also failed"}\n',
      ]);
      expect(written(err)).toEqual(['{"level":50,"time":1,"msg":"failed"}\n']);
    } finally {
      out.mockRestore();
      err.mockRestore();
    }
  });

  test('a getter that throws marks its field unreadable and the line is still written', () => {
    const { logger, records } = capture();
    const hostile = {
      ok: 1,
      get detail(): string {
        throw new Error('getter failed');
      },
    };
    const refusing = new Proxy(
      {},
      {
        ownKeys() {
          throw new Error('keys refused');
        },
      },
    );
    expect(() => logger.error('hostile data', hostile)).not.toThrow();
    expect(() => logger.error('refusing data', refusing)).not.toThrow();
    const seen: Array<Record<string, unknown> | undefined> = [];
    createBoundedLogger({
      sink: {
        info: () => undefined,
        warn: () => undefined,
        debug: () => undefined,
        error: (_message, data) => void seen.push(data),
      },
    }).error('hostile data', hostile);
    expect(records()).toEqual([
      expect.objectContaining({
        level: 50,
        msg: 'hostile data',
        ok: 1,
        detail: '[unreadable]',
      }),
      expect.objectContaining({ level: 50, msg: 'refusing data', data: '[unreadable]' }),
    ]);
    expect(seen).toEqual([{ ok: 1, detail: '[unreadable]' }]);
  });

  test('a caller that writes lines itself cannot also route them by level', () => {
    // @ts-expect-error — `stderrFrom` routes the standard streams; with `write` it would do nothing.
    const options: JsonLoggerOptions = { write: () => undefined, stderrFrom: 'error' };
    expect(options.stderrFrom).toBe('error');
  });
});
