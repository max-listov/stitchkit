import { describe, expect, test } from 'bun:test';
import pg from 'pg';
import {
  type PostgresConnectionConfig,
  type PostgresConnectionOptions,
  postgresConnectionConfig,
} from '../src/entrypoints/postgres';

describe('postgresConnectionConfig', () => {
  test('builds default TimeZone=UTC config from string or plain object and preserves extra pool fields', () => {
    const baseUrl = 'postgres://user:password@127.0.0.1:5432/app';
    expect(postgresConnectionConfig(baseUrl)).toEqual({
      connectionString: baseUrl,
      options: '-c TimeZone=UTC',
    });

    // Preserves extra pg.PoolConfig fields with exact typing (including interfaces without index signatures).
    interface CustomPoolConfig extends pg.PoolConfig {
      connectionString: string;
      max: number;
      idleTimeoutMillis: number;
    }
    const poolInput: CustomPoolConfig = {
      connectionString: `${baseUrl}?options=-c%20statement_timeout=5000`,
      options: '-c lock_timeout=2000',
      max: 12,
      idleTimeoutMillis: 30_000,
    };
    const poolResult = postgresConnectionConfig(poolInput, {
      parameters: { idle_in_transaction_session_timeout: '10000' },
      searchPath: ['tenant_a', 'public'],
    });
    const typedMax: number = poolResult.max;
    const typedIdle: number = poolResult.idleTimeoutMillis;
    const asPgPoolConfig: pg.PoolConfig = poolResult;
    expect(typedMax).toBe(12);
    expect(typedIdle).toBe(30_000);
    expect(asPgPoolConfig).toEqual({
      connectionString: baseUrl,
      options:
        '-c statement_timeout=5000 -c lock_timeout=2000 -c idle_in_transaction_session_timeout=10000 -c search_path=tenant_a,public -c TimeZone=UTC',
      max: 12,
      idleTimeoutMillis: 30_000,
    });

    // timeZone: null omits TimeZone and removes stale/blank options completely from the returned object.
    const noOptions = postgresConnectionConfig(baseUrl, { timeZone: null });
    expect(noOptions).toEqual({ connectionString: baseUrl });
    expect('options' in noOptions).toBe(false);

    const strippedBlank = postgresConnectionConfig(
      { connectionString: `${baseUrl}?options=`, options: '   ', max: 4 },
      { timeZone: null },
    );
    expect(strippedBlank).toEqual({ connectionString: baseUrl, max: 4 });
    expect('options' in strippedBlank).toBe(false);

    // Explicit type checks for exported shapes under exactOptionalPropertyTypes.
    const opts: PostgresConnectionOptions = {
      timeZone: undefined,
      searchPath: undefined,
      parameters: undefined,
    };
    const cfg: PostgresConnectionConfig = postgresConnectionConfig(baseUrl, opts);
    expect(cfg.options).toBe('-c TimeZone=UTC');
  });

  test('strips options query segments surgically without rewriting unrelated parameters, Unix sockets, or percent-encoded credentials', () => {
    // URL without ?options= is returned byte-for-byte untouched (preserving raw % in password and literal / in host/sslrootcert).
    const rawPercentAuth = ['user', 'p%ass'].join(':');
    const untouchedUrl = `postgres://${rawPercentAuth}@localhost/app?host=/var/run/postgresql&sslrootcert=/etc/ssl/ca.pem`;
    expect(postgresConnectionConfig(untouchedUrl)).toEqual({
      connectionString: untouchedUrl,
      options: '-c TimeZone=UTC',
    });

    // Conflicting ?options= with unrelated params preserves unrelated params verbatim and puts enforced options last.
    const conflicting = `postgres://${rawPercentAuth}@localhost/app?host=/var/run/postgresql&options=-c%20statement_timeout=5000%20-c%20TimeZone=Asia/Tokyo%20-c%20search_path=public&sslmode=disable`;
    const merged = postgresConnectionConfig(conflicting, {
      searchPath: 'tenant_1, public',
    });
    expect(merged).toEqual({
      connectionString: `postgres://${rawPercentAuth}@localhost/app?host=/var/run/postgresql&sslmode=disable`,
      options:
        '-c statement_timeout=5000 -c TimeZone=Asia/Tokyo -c search_path=public -c search_path=tenant_1,public -c TimeZone=UTC',
    });
    // Real pg.Client / pg-connection-string must parse the surgical output without double-encoding %2F in host.
    const pgClient = new pg.Client(merged);
    expect(pgClient.host).toBe('/var/run/postgresql');
    expect(pgClient.database).toBe('app');
    expect(pgClient.password).toBe('p%ass');

    // Empty ?options=, bare ?options, percent-encoded ?%6fptions=, and multiple ?options= are all stripped in order.
    expect(postgresConnectionConfig('postgres://localhost/db?options=')).toEqual({
      connectionString: 'postgres://localhost/db',
      options: '-c TimeZone=UTC',
    });
    expect(postgresConnectionConfig('postgres://localhost/db?options')).toEqual({
      connectionString: 'postgres://localhost/db',
      options: '-c TimeZone=UTC',
    });
    expect(
      postgresConnectionConfig(
        'postgres://localhost/db?%6fptions=-c%20TimeZone=Asia/Tokyo',
      ),
    ).toEqual({
      connectionString: 'postgres://localhost/db',
      options: '-c TimeZone=Asia/Tokyo -c TimeZone=UTC',
    });
    expect(
      postgresConnectionConfig(
        'postgres://localhost/db?options=-c%20statement_timeout=5000&sslmode=require&options=-c%20lock_timeout=1000',
      ),
    ).toEqual({
      connectionString: 'postgres://localhost/db?sslmode=require',
      options: '-c statement_timeout=5000 -c lock_timeout=1000 -c TimeZone=UTC',
    });

    // Fragment after # is preserved untouched and ?options= inside fragment is not treated as query.
    expect(
      postgresConnectionConfig(
        'postgres://localhost/db?options=-c%20work_mem=4MB#frag?options=x',
      ),
    ).toEqual({
      connectionString: 'postgres://localhost/db#frag?options=x',
      options: '-c work_mem=4MB -c TimeZone=UTC',
    });

    // Empty-host Unix socket URLs (@/ and ///), IPv6, percent-encoded socket host, socket:, and raw /path.
    const emptyHostCreds =
      'postgres://user:password@/app?host=/var/run/postgresql&options=-c%20statement_timeout=3000';
    expect(postgresConnectionConfig(emptyHostCreds)).toEqual({
      connectionString: 'postgres://user:password@/app?host=/var/run/postgresql',
      options: '-c statement_timeout=3000 -c TimeZone=UTC',
    });
    const emptyHostTripleSlash =
      'postgres:///app?host=/var/run/postgresql&options=-c%20statement_timeout=3000';
    expect(postgresConnectionConfig(emptyHostTripleSlash)).toEqual({
      connectionString: 'postgres:///app?host=/var/run/postgresql',
      options: '-c statement_timeout=3000 -c TimeZone=UTC',
    });
    expect(
      postgresConnectionConfig(
        'socket:/var/run/postgresql?db=app&options=-c%20lock_timeout=500',
      ),
    ).toEqual({
      connectionString: 'socket:/var/run/postgresql?db=app',
      options: '-c lock_timeout=500 -c TimeZone=UTC',
    });
    expect(postgresConnectionConfig('/var/run/postgresql app')).toEqual({
      connectionString: '/var/run/postgresql app',
      options: '-c TimeZone=UTC',
    });
    expect(postgresConnectionConfig('postgres://[::1]:5432/app')).toEqual({
      connectionString: 'postgres://[::1]:5432/app',
      options: '-c TimeZone=UTC',
    });
    expect(postgresConnectionConfig('postgres://%2Fvar%2Frun%2Fpostgresql/app')).toEqual({
      connectionString: 'postgres://%2Fvar%2Frun%2Fpostgresql/app',
      options: '-c TimeZone=UTC',
    });
  });

  test('applies timeZone, searchPath, and parameters in order and rejects injection or reserved option names', () => {
    const url = 'postgres://localhost/app';

    // Valid IANA, UTC offset, Etc/GMT±N, and POSIX TZ rules.
    for (const tz of [
      'UTC',
      'Asia/Kuala_Lumpur',
      '-05:00',
      '+08:00',
      'Etc/GMT+8',
      'EST5EDT,M3.2.0,M11.1.0',
    ]) {
      expect(postgresConnectionConfig(url, { timeZone: tz }).options).toBe(
        `-c TimeZone=${tz}`,
      );
    }
    for (const badTz of [
      '',
      '   ',
      'UTC -c search_path=evil',
      'UTC\n',
      'UTC;DROP',
      '../etc/passwd',
      'UTC\\',
      'UTC=1',
      'a'.repeat(129),
    ]) {
      expect(() => postgresConnectionConfig(url, { timeZone: badTz })).toThrow(TypeError);
    }

    // Valid searchPath string and array forms, including $user and quoted identifiers.
    expect(postgresConnectionConfig(url, { searchPath: '$user, public' }).options).toBe(
      '-c search_path=$user,public -c TimeZone=UTC',
    );
    expect(
      postgresConnectionConfig(url, {
        searchPath: ['"$user"', '"my-schema"', '"a""b"', 'public'],
      }).options,
    ).toBe('-c search_path="$user","my-schema","a""b",public -c TimeZone=UTC');
    for (const badPath of [
      '',
      '   ',
      'public,',
      ',public',
      'a,,b',
      '""',
      '"a b"',
      'public -c TimeZone=Asia/Tokyo',
      'a'.repeat(64),
      [],
      ['a,b'],
      [' public '],
      ['""'],
    ]) {
      expect(() => postgresConnectionConfig(url, { searchPath: badPath })).toThrow(
        TypeError,
      );
    }

    // Parity with pg-connection-string: `??options=` and `&?options=` have key `?options`, not `options`.
    for (const weirdUrl of [
      'postgres://localhost/app??options=-c%20TimeZone=Asia/Tokyo',
      'postgres://localhost/app?sslmode=disable&?options=-c%20TimeZone=Asia/Tokyo',
    ]) {
      const pgClient = new pg.Client(weirdUrl);
      const pgParams: unknown = Reflect.get(pgClient, 'connectionParameters');
      const pgOptions: unknown =
        typeof pgParams === 'object' && pgParams !== null
          ? Reflect.get(pgParams, 'options')
          : undefined;
      expect(pgOptions).toBeUndefined();
      const cfg = postgresConnectionConfig(weirdUrl);
      expect(cfg.connectionString).toBe(weirdUrl);
      expect(cfg.options).toBe('-c TimeZone=UTC');
    }

    // Valid parameters (including qualified custom GUCs) and forbidden reserved/duplicate/unsafe ones.
    expect(
      postgresConnectionConfig(url, {
        parameters: { statement_timeout: '5000', 'app.tenant_id': 'acme_42' },
        searchPath: 'tenant_1',
      }).options,
    ).toBe(
      '-c statement_timeout=5000 -c app.tenant_id=acme_42 -c search_path=tenant_1 -c TimeZone=UTC',
    );

    const badParamSets: ReadonlyArray<Record<string, string>> = [
      { timezone: 'UTC' },
      { TimeZone: 'Asia/Tokyo' },
      { search_path: 'public' },
      { SEARCH_PATH: 'public' },
      { statement_timeout: '1000', Statement_Timeout: '2000' },
      { 'bad-name': '1' },
      { statement_timeout: '' },
      { statement_timeout: '5000 -c TimeZone=Asia/Tokyo' },
      { statement_timeout: '5000\\' },
      { statement_timeout: '5000\n' },
    ];
    for (const badParams of badParamSets) {
      expect(() =>
        postgresConnectionConfig(url, { timeZone: null, parameters: badParams }),
      ).toThrow(TypeError);
    }
  });

  test('enforces pg_split_opts boundaries and fails closed on invalid connectionString without leaking passwords', () => {
    const url = 'postgres://localhost/app';

    // Preserves valid escaped trailing space and escaped literal trailing backslash.
    expect(
      postgresConnectionConfig({
        connectionString: url,
        options: '-c application_name=my\\ app\\ ',
      }).options,
    ).toBe('-c application_name=my\\ app\\  -c TimeZone=UTC');
    expect(
      postgresConnectionConfig({
        connectionString: url,
        options: '-c application_name=my\\ app\\\\',
      }).options,
    ).toBe('-c application_name=my\\ app\\\\ -c TimeZone=UTC');

    // Rejects odd trailing backslash, standalone --, incomplete -c, NUL/control chars, and Unicode whitespace.
    for (const badOpt of [
      '-c application_name=foo\\',
      '-c application_name=foo\\\\\\',
      '-c statement_timeout=5000 --',
      '-- -c statement_timeout=5000',
      '-c statement_timeout=5000 -c',
      '-c',
      '-c statement_timeout=5000\0',
      '-c statement_timeout=5000\n',
      '-c\u00a0statement_timeout=5000',
    ]) {
      expect(() =>
        postgresConnectionConfig({ connectionString: url, options: badOpt }),
      ).toThrow(TypeError);
      expect(() =>
        postgresConnectionConfig(`${url}?options=${encodeURIComponent(badOpt)}`),
      ).toThrow(TypeError);
    }

    // Invalid connection strings and non-plain objects fail closed.
    for (const badUrl of [
      '',
      '   ',
      ' postgres://localhost/app ',
      'postgres://localhost/app\n',
      'postgres:opaque',
      'postgresql:opaque',
      'socket:',
      'socket:?db=app',
      'http://127.0.0.1:5432/app',
      'mysql://localhost/app',
      'not-a-url',
    ]) {
      expect(() => postgresConnectionConfig(badUrl)).toThrow(TypeError);
    }
    for (const nonPlain of [
      null,
      undefined,
      123,
      [],
      new URL('postgres://localhost/app'),
      new Date(),
      new (class Custom {
        connectionString = 'postgres://localhost/app';
      })(),
    ]) {
      expect(() =>
        Reflect.apply(postgresConnectionConfig, undefined, [nonPlain]),
      ).toThrow(TypeError);
    }
    expect(() =>
      Reflect.apply(postgresConnectionConfig, undefined, [url, new Date()]),
    ).toThrow(TypeError);
    expect(() =>
      Reflect.apply(postgresConnectionConfig, undefined, [url, { parameters: [] }]),
    ).toThrow(TypeError);

    // Password redaction: neither message nor cause may contain credentials from an invalid URL.
    const secret = 'super-secret-password-999';
    const invalidAuth = ['user', secret].join(':');
    let caught: unknown;
    try {
      postgresConnectionConfig(`postgres://${invalidAuth}@bad host:notaport/db`);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(TypeError);
    expect(caught instanceof Error ? caught.message : '').not.toContain(secret);
    expect(caught instanceof Error ? caught.cause : undefined).toBeUndefined();
  });
});
