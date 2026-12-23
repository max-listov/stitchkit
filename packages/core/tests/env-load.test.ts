import { afterAll, describe, expect, test } from 'bun:test';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseEnv } from 'node:util';
import { runInNewContext } from 'node:vm';
import dotenv from 'dotenv';
import { z } from 'zod';
import { defineEnv, EnvError } from '../src/entrypoints/env';
import { parseEnvFileText, readEnvFile } from '../src/entrypoints/env/file';
import { loadOnDemand } from './support/load-on-demand';
import { reapAfterEachTest, trackProcess } from './support/process-reaper';

reapAfterEachTest();

/** Every form the grammar accepts, once. */
const ACCEPTED = [
  '# a comment',
  '',
  'export EXPORTED=yes',
  'SPACED = "a b c"',
  'MULTI="line one',
  'line two  "',
  'ESCAPED="one\\ntwo"',
  'COMMENTED=value # note',
  "SINGLE='x y # not a comment'",
  "SINGLE_MULTI='a",
  "b'",
  "LITERAL='C:\\dir\\n $HOME'",
  'EQUALS=x=y',
  "APOSTROPHE=it's",
  'DOLLAR=p$ss',
  'EMPTY=',
  'QUOTED_EMPTY=""',
  'TRAILING=value   ',
  '',
].join('\n');

const dir = mkdtempSync(join(tmpdir(), 'stitchkit-env-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function envFile(name: string, text: string): string {
  const path = join(dir, name);
  writeFileSync(path, text);
  return path;
}

const variables = defineEnv({
  DATABASE_URL: z.url(),
  PORT: z.coerce.number().int().default(3000),
  LOG_LEVEL: z.string().optional(),
});

function issueReasons(run: () => unknown): string[] {
  try {
    run();
  } catch (error) {
    if (error instanceof EnvError) return error.issues.map((issue) => issue.reason);
    throw error;
  }
  return [];
}

describe('load precedence', () => {
  const path = envFile(
    'precedence.env',
    'DATABASE_URL=postgres://file/db\nPORT=4000\nLOG_LEVEL=\n',
  );

  test("precedence 'environment' keeps the process value and 'file' replaces it", () => {
    const environment = { PORT: '5000', LOG_LEVEL: 'debug' };
    const kept = variables.load({
      file: readEnvFile(path, { required: true }),
      environment,
    });
    expect(kept).toEqual({
      DATABASE_URL: 'postgres://file/db',
      PORT: 5000,
      LOG_LEVEL: 'debug',
    });
    const replaced = variables.load({
      file: readEnvFile(path, { required: true, precedence: 'file' }),
      environment,
    });
    expect(replaced).toEqual({
      DATABASE_URL: 'postgres://file/db',
      PORT: 4000,
      LOG_LEVEL: 'debug',
    });
  });

  test('an empty value on either side never hides the other', () => {
    const environment = { PORT: '', DATABASE_URL: 'postgres://env/db' };
    expect(
      variables.load({ file: readEnvFile(path, { required: true }), environment }),
    ).toEqual({
      DATABASE_URL: 'postgres://env/db',
      PORT: 4000,
    });
    const fileEmpty = envFile('empty.env', 'PORT=\nDATABASE_URL=\n');
    expect(readEnvFile(fileEmpty).values).toEqual({ PORT: '', DATABASE_URL: '' });
    expect(
      variables.load({
        file: readEnvFile(fileEmpty, { required: true, precedence: 'file' }),
        environment: { PORT: '7000', DATABASE_URL: 'postgres://env/db' },
      }),
    ).toEqual({ DATABASE_URL: 'postgres://env/db', PORT: 7000 });
  });

  test('environment replaces process.env, and without it load reads process.env', () => {
    process.env.STITCHKIT_ENV_TEST_URL = 'postgres://process/db';
    try {
      const own = defineEnv({ STITCHKIT_ENV_TEST_URL: z.url() });
      expect(own.load()).toEqual({ STITCHKIT_ENV_TEST_URL: 'postgres://process/db' });
      expect(
        own.load({ environment: { STITCHKIT_ENV_TEST_URL: 'postgres://given/db' } }),
      ).toEqual({
        STITCHKIT_ENV_TEST_URL: 'postgres://given/db',
      });
    } finally {
      delete process.env.STITCHKIT_ENV_TEST_URL;
    }
  });

  test('load never writes process.env', () => {
    process.env.STITCHKIT_ENV_EMPTY = '';
    try {
      const before = { ...process.env };
      const own = defineEnv({
        STITCHKIT_ENV_EMPTY: z.string().optional(),
        FROM_FILE_ONLY: z.string(),
      });
      const file = envFile(
        'only.env',
        'FROM_FILE_ONLY=value\nSTITCHKIT_ENV_EMPTY=filled\n',
      );
      expect(own.load({ file: readEnvFile(file, { required: true }) })).toEqual({
        STITCHKIT_ENV_EMPTY: 'filled',
        FROM_FILE_ONLY: 'value',
      });
      expect({ ...process.env }).toEqual(before);
      expect(process.env.FROM_FILE_ONLY).toBeUndefined();
    } finally {
      delete process.env.STITCHKIT_ENV_EMPTY;
    }
  });
});

describe('load file', () => {
  test('a missing file is refused when required and reads nothing when not', () => {
    const path = join(dir, 'absent.env');
    expect(
      issueReasons(() =>
        variables.load({
          file: readEnvFile(path, { required: true, precedence: 'file' }),
          environment: {},
        }),
      ),
    ).toEqual(['file-missing']);
    expect(
      variables.load({
        file: readEnvFile(path, { required: false, precedence: 'file' }),
        environment: { DATABASE_URL: 'postgres://env/db' },
      }),
    ).toEqual({ DATABASE_URL: 'postgres://env/db', PORT: 3000 });
  });

  test('readEnvFile reads a missing file as empty and keeps the process value by default', () => {
    const missing = join(dir, 'never-written.env');
    const absent = readEnvFile(missing);
    expect(absent).toEqual({ values: {}, precedence: 'environment' });
    expect(Object.isFrozen(absent)).toBe(true);
    expect(Object.isFrozen(absent.values)).toBe(true);
    expect(issueReasons(() => readEnvFile(missing, { required: true }))).toEqual([
      'file-missing',
    ]);
    const path = envFile('defaults.env', 'DATABASE_URL=postgres://file/db\nPORT=4000\n');
    const read = readEnvFile(path);
    expect(read.precedence).toBe('environment');
    expect(variables.load({ file: read, environment: { PORT: '5000' } })).toEqual({
      DATABASE_URL: 'postgres://file/db',
      PORT: 5000,
    });
  });

  test("parseEnvFileText reads text by the file grammar and names its source, never the line's text", () => {
    const text = '\uFEFFDATABASE_URL=postgres://text/db\n# note\nPORT="4000"\n';
    const parsed = parseEnvFileText(text, { source: 'DEPLOY_ENV payload' });
    expect(parsed).toEqual({ DATABASE_URL: 'postgres://text/db', PORT: '4000' });
    expect(Object.isFrozen(parsed)).toBe(true);
    // The same text read from a file gives the same assignments: one grammar.
    expect(readEnvFile(envFile('same.env', text)).values).toEqual(parsed);
    const refused = (() => {
      try {
        parseEnvFileText('NAME=site\nSECRET=`sk-live`\n', {
          source: 'DEPLOY_ENV payload',
        });
      } catch (error) {
        return error;
      }
      return undefined;
    })();
    expect(refused).toBeInstanceOf(EnvError);
    expect(refused instanceof EnvError && refused.issues).toEqual([
      expect.objectContaining({ reason: 'file-invalid', file: 'DEPLOY_ENV payload' }),
    ]);
    expect(String(refused instanceof Error && refused.message)).toContain(
      'DEPLOY_ENV payload',
    );
    expect(String(refused instanceof Error && refused.message)).toContain('line 2');
    expect(String(refused instanceof Error && refused.message)).not.toContain('sk-live');
  });

  test('a file that exists and cannot be read is refused even when not required', () => {
    const directory = join(dir, 'a-directory.env');
    mkdirSync(directory, { recursive: true });
    expect(issueReasons(() => readEnvFile(directory))).toEqual(['file-unreadable']);
    const invalid = join(dir, 'invalid.env');
    writeFileSync(invalid, new Uint8Array([0x41, 0x3d, 0xff, 0xfe]));
    expect(issueReasons(() => readEnvFile(invalid))).toEqual(['file-unreadable']);
    if (process.getuid?.() !== 0) {
      const locked = envFile('locked.env', 'A=1\n');
      chmodSync(locked, 0o000);
      expect(issueReasons(() => readEnvFile(locked, { required: false }))).toEqual([
        'file-unreadable',
      ]);
    }
  });

  test('a relative path is refused and a file: URL is read', () => {
    expect(() => readEnvFile('relative.env')).toThrow(/absolute/);
    expect(() => readEnvFile('relative.env', { required: true })).toThrow(TypeError);
    expect(() => readEnvFile(new URL('https://example.com/.env'))).toThrow(TypeError);
    const path = envFile('url.env', 'A=from-url\n');
    expect(readEnvFile(pathToFileURL(path), { required: true }).values).toEqual({
      A: 'from-url',
    });
  });

  test('a byte order mark does not become part of the first name', () => {
    const path = envFile('bom.env', '﻿FIRST=1\nSECOND=2\n');
    expect(readEnvFile(path, { required: true }).values).toEqual({
      FIRST: '1',
      SECOND: '2',
    });
  });

  test('the grammar reads plain, quoted, multiline, exported and commented assignments', () => {
    const path = envFile('grammar.env', `${ACCEPTED}CRLF=ok\r\n`);
    expect(readEnvFile(path, { required: true }).values).toEqual({
      EXPORTED: 'yes',
      SPACED: 'a b c',
      MULTI: 'line one\nline two  ',
      ESCAPED: 'one\ntwo',
      COMMENTED: 'value',
      SINGLE: 'x y # not a comment',
      SINGLE_MULTI: 'a\nb',
      LITERAL: 'C:\\dir\\n $HOME',
      EQUALS: 'x=y',
      APOSTROPHE: "it's",
      DOLLAR: 'p$ss',
      EMPTY: '',
      QUOTED_EMPTY: '',
      CRLF: 'ok',
      TRAILING: 'value',
    });
  });

  test('every line the grammar reads, Bun, Node and dotenv read the same way', async () => {
    const node = Bun.which('node');
    if (node === null) throw new Error('node is required to compare the runtimes');
    const path = envFile('agreed.env', ACCEPTED);
    const text = readFileSync(path, 'utf8');
    const script =
      "const {parseEnv}=require('node:util');" +
      "process.stdout.write(JSON.stringify(parseEnv(require('node:fs').readFileSync(process.argv[1],'utf8'))));";
    const child = Bun.spawn([node, '-e', script, path], {
      stdout: 'pipe',
      stderr: 'pipe',
    });
    trackProcess(child.pid);
    const [stdout, exitCode] = await Promise.all([
      new Response(child.stdout).text(),
      child.exited,
    ]);
    expect(exitCode).toBe(0);
    const ours = readEnvFile(path, { required: true }).values;
    expect(Object.keys(ours).length).toBe(14);
    expect(JSON.parse(stdout)).toEqual(ours);
    expect(parseEnv(text)).toEqual(ours);
    expect(ours).toEqual(dotenv.parse(text));
  });

  test('a line the common parsers read differently is refused by its number, without its text', () => {
    const refusals: Array<[string, string]> = [
      [
        'A=1\nPASSWORD="say \\"secret-word\\""\n',
        'line 2: a double-quoted value takes no escape',
      ],
      ['PASSWORD="secret-word"tail\n', 'line 1: text follows the closing quote'],
      ['PASSWORD=secret#word\n', 'line 1: quote a value that contains #'],
      ['A=1\nsecret-word\n', 'line 2: is not NAME=value'],
      ['PASSWORD="secret-word\nB=2\n', 'line 1: the quote opened here is never closed'],
      ["PASSWORD='secret-word\n", 'line 1: the quote opened here is never closed'],
      ['PASSWORD=`secret-word`\n', 'line 1: backtick quotes are not read'],
      ['secret-word=1\n', 'line 1: the name before = is not a variable name'],
      ['A=1\nA=2\n', 'line 2: A is already set on line 1'],
      [
        'PASSWORD=secret-word\u00a0\n',
        'line 1: holds whitespace other than a space or a tab',
      ],
      ['A=1\nPASSWORD= \nB=secret-word\n', 'line 2: an empty value has blanks after ='],
      ['export PASSWORD=\nB=secret-word\n', 'line 1: an exported variable has no value'],
      [
        'A=\n  # secret-word=1\n',
        'line 2: a comment starts at the beginning of its line',
      ],
      ["PASSWORD='secret-word\\'\n", 'line 1: a backslash before a single quote'],
      ['__proto__=secret-word\n', 'line 1: __proto__ is not a variable name'],
    ];
    for (const [text, expected] of refusals) {
      const path = envFile('refused.env', text);
      let refusal: unknown;
      try {
        readEnvFile(path, { required: true });
      } catch (error) {
        refusal = error;
      }
      if (!(refusal instanceof EnvError))
        throw new Error(`accepted: ${JSON.stringify(text)}`);
      expect(refusal.issues.map((issue) => issue.reason)).toEqual(['file-invalid']);
      expect(refusal.message).toContain(expected);
      expect(refusal.message).not.toContain('secret-word');
    }
  });

  test('a symlinked file is read through its link, as a release links its .env', () => {
    const target = envFile('linked-target.env', 'LINKED=yes\n');
    const link = join(dir, 'linked.env');
    rmSync(link, { force: true });
    symlinkSync(target, link);
    expect(readEnvFile(link, { required: true }).values).toEqual({ LINKED: 'yes' });
  });

  test('a file over the size limit is refused', () => {
    const path = envFile('large.env', `A=${'x'.repeat(256 * 1024)}\n`);
    expect(issueReasons(() => readEnvFile(path, { required: true }))).toEqual([
      'file-unreadable',
    ]);
  });

  test('EnvError.is and instanceof recognize instances across module copies and realms while rejecting fakes', async () => {
    const brand = Symbol.for('stitchkit.EnvError');
    const local = new EnvError([
      { reason: 'missing', name: 'PORT', message: 'is not set' },
    ]);
    const descriptor = Object.getOwnPropertyDescriptor(local, brand);
    expect(descriptor).toEqual({
      value: true,
      writable: false,
      enumerable: false,
      configurable: false,
    });
    expect(Object.getOwnPropertySymbols(local)).toContain(brand);
    expect(Object.prototype.propertyIsEnumerable.call(local, brand)).toBe(false);
    expect(Object.getOwnPropertySymbols({ ...local })).not.toContain(brand);
    expect(JSON.stringify(local)).not.toContain('stitchkit.EnvError');
    expect(EnvError.is(local)).toBe(true);
    expect(local instanceof EnvError).toBe(true);

    let thrown: unknown;
    try {
      defineEnv({ REQUIRED_KEY: z.string() }).parse({});
    } catch (error) {
      thrown = error;
    }
    expect(EnvError.is(thrown)).toBe(true);
    expect(thrown instanceof EnvError).toBe(true);

    // Import a physically separate copy of the leaf module so EnvError has a distinct constructor.
    const issuesCopy = join(dir, 'issues-copy.ts');
    writeFileSync(
      issuesCopy,
      readFileSync(join(import.meta.dir, '../src/env/issues.ts'), 'utf8'),
    );
    const otherModule = await loadOnDemand(() => import(pathToFileURL(issuesCopy).href));
    const OtherEnvError: typeof EnvError = otherModule.EnvError;
    expect(OtherEnvError).not.toBe(EnvError);
    const fromOtherCopy = new OtherEnvError([
      { reason: 'missing', name: 'OTHER', message: 'is not set' },
    ]);
    expect(Object.getPrototypeOf(fromOtherCopy)).not.toBe(EnvError.prototype);
    expect(EnvError.is(fromOtherCopy)).toBe(true);
    expect(fromOtherCopy instanceof EnvError).toBe(true);
    expect(OtherEnvError.is(local)).toBe(true);
    expect(local instanceof OtherEnvError).toBe(true);

    const crossRealm = runInNewContext(
      "const e = new Error('env'); Object.defineProperty(e, Symbol.for('stitchkit.EnvError'), { value: true }); e;",
    );
    expect(EnvError.is(crossRealm)).toBe(true);
    expect(crossRealm instanceof EnvError).toBe(true);

    class SubEnvError extends EnvError {}
    const sub = new SubEnvError([]);
    expect(EnvError.is(sub)).toBe(true);
    expect(sub instanceof EnvError).toBe(true);
    expect(sub instanceof SubEnvError).toBe(true);
    expect(local instanceof SubEnvError).toBe(false);
    expect(fromOtherCopy instanceof SubEnvError).toBe(false);

    for (const fake of [
      new Error('plain'),
      Object.assign(new Error('spoofed'), { name: 'EnvError', issues: [] }),
      { name: 'EnvError', issues: [] },
      Object.create(null),
      Object.create(EnvError.prototype),
      Object.create(local),
      null,
      undefined,
      'EnvError',
      42,
      true,
    ]) {
      expect(EnvError.is(fake)).toBe(false);
      expect(fake instanceof EnvError).toBe(false);
    }
  });
});
