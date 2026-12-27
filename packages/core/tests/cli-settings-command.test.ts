/** `<program> settings`: the command over `defineSettings`. → ADR 0393 */
import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { z } from 'zod';
import { createCli, defineSettingsCommand } from '../src/entrypoints/cli';
import { secret } from '../src/entrypoints/env';
import { defineSettings, programFolders } from '../src/entrypoints/program';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function program() {
  const root = mkdtempSync(join(tmpdir(), 'stitchkit-settings-'));
  roots.push(root);
  const folders = programFolders({ name: 'notes', kind: 'user', root });
  const settings = defineSettings({
    folders,
    settings: {
      places: {
        schema: z.int().min(1),
        default: 2,
        changes: 'How many runs go at once',
        check: (value) => (value > 5 ? { warn: 'runs will wait' } : undefined),
      },
      priorities: {
        schema: z.record(z.string(), z.int()),
        default: {},
        changes: 'Which project goes first',
      },
      stands: {
        schema: z.object({ sleep: z.boolean(), keep: z.array(z.string()) }),
        default: { sleep: true, keep: [] },
        changes: 'When stands sleep',
      },
      title: { schema: z.string(), default: '', changes: 'The name in the window' },
      account: {
        schema: z
          .union([
            z.literal('dynamic'),
            z.strictObject({ user: z.string(), group: z.string() }),
            z.array(z.string()),
          ])
          .optional(),
        changes: 'Who the application runs as',
      },
      token: {
        schema: secret(z.string()).optional(),
        changes: 'The key of the hub',
        restart: true,
      },
    },
  });
  const run = async (argv: string[], typed?: string) => {
    const input = new PassThrough();
    input.end(typed ?? '');
    let out = '';
    let err = '';
    let code = -1;
    await createCli({
      name: 'notes',
      version: '1.0.0',
      commands: [defineSettingsCommand(settings, { input })],
      argv: ['settings', ...argv],
      stdout: (text) => {
        out += text;
      },
      stderr: (text) => {
        err += text;
      },
      exit: (value) => {
        code = value;
      },
      stdin: async () => null,
    });
    return { out, err, code };
  };
  return { settings, folders, run };
}

describe('the settings command', () => {
  test('shows all the settings, one, and one entry', async () => {
    const { settings, run } = program();
    await settings.change([{ name: 'priorities', value: { wire: 10 } }], {
      why: 'it ships today',
      by: 'ann',
    });
    const all = await run([]);
    expect(all.code).toBe(0);
    expect(all.out).toContain('places: 2 (default)\n  How many runs go at once\n');
    expect(all.out).toContain(
      'token: not set\n  The key of the hub. Takes effect after a restart',
    );
    const one = await run(['priorities']);
    expect(one.out).toContain('priorities: {"wire":10}');
    expect(one.out).toMatch(/Changed .* by ann: it ships today/);
    expect((await run(['priorities', 'wire'])).out).toContain('priorities: 10');
    expect((await run(['priorities', 'gram'])).out).toContain('priorities: not set');
  });

  test('reads the text of the line as the schema of the setting wants it', async () => {
    const { settings, run } = program();
    const why = ['--why', 'the test'];
    expect((await run(['places', '3', ...why])).out).toBe('places: 2 → 3\n');
    expect((await run(['priorities', 'wire.service', '10', ...why])).out).toBe(
      'priorities wire.service: not set → 10\n',
    );
    await run(['stands', 'sleep', 'false', ...why]);
    await run(['stands', 'keep', '["a","b"]', ...why]);
    await run(['title', '007', ...why]);
    const { places, priorities, stands, title } = settings.read();
    expect({ places, priorities, stands, title }).toEqual({
      places: 3,
      priorities: { 'wire.service': 10 },
      stands: { sleep: false, keep: ['a', 'b'] },
      title: '007',
    });
    await run(['priorities', '--value', '{"gram":1}', ...why]);
    expect(settings.read().priorities).toEqual({ gram: 1 });
    await run(['priorities', 'gram', '--reset', ...why]);
    expect(settings.read().priorities).toEqual({});
    expect((await run(['places', '--reset', ...why])).out).toBe('places: 3 → 2\n');
  });

  test('a setting that is a word or an object takes both', async () => {
    const { settings, run } = program();
    const why = ['--why', 'the test'];
    const account = { user: 'app', group: 'app' };
    expect((await run(['account', 'dynamic', ...why])).code).toBe(0);
    expect(settings.read().account).toBe('dynamic');
    expect(
      (await run(['account', '--value', JSON.stringify(account), ...why])).code,
    ).toBe(0);
    expect(settings.read().account).toEqual(account);
    expect((await run(['account', '["a","b"]', ...why])).code).toBe(0);
    expect(settings.read().account).toEqual(['a', 'b']);
    // Neither a word it knows nor an object it accepts.
    for (const wrong of ['static', '{"user":"app"}', '{"user"']) {
      const refused = await run(['account', wrong, ...why]);
      expect(refused.code).not.toBe(0);
      expect(refused.err).toContain('account');
    }
    expect(settings.read().account).toEqual(['a', 'b']);
  });

  test('--dry-run checks the change and makes nothing', async () => {
    const { folders, run } = program();
    const plan = await run(['places', '7', '--dry-run']);
    expect(plan.out).toBe(
      'Not changed, this is the plan:\nplaces: 2 → 7\nWarning: places: runs will wait\n',
    );
    const json = JSON.parse((await run(['places', '7', '--dry-run', '--json'])).out);
    expect(json).toMatchObject({
      applied: false,
      changed: [{ name: 'places', from: 2, to: 7 }],
    });
    expect(existsSync(folders.config)).toBe(false);
  });

  test('a secret is piped or typed, never on the line, and never shown', async () => {
    const { settings, run } = program();
    const onLine = await run(['token', 's3cret', '--why', 'x']);
    expect(onLine.code).not.toBe(0);
    expect(onLine.err).toContain('token is a secret');
    const piped = await run(['token', '--why', 'a new key'], 's3cret\n');
    expect(piped).toEqual({
      out: 'token: a new secret value. Restart the program to use it\n',
      err: '',
      code: 0,
    });
    expect(settings.read().token).toBe('s3cret');
    const shown = await run(['token', '--json']);
    for (const { out, err } of [onLine, piped, shown, await run(['token'])])
      expect(out + err).not.toContain('s3cret');
  });

  test.each<[string, string[], string]>([
    ['a name that is no setting', ['plces', '3'], 'The settings are: places, priorities'],
    ['no reason', ['places', '3'], '--why'],
    ['no value', ['places', '--why', 'x'], 'places was given no value'],
    [
      'a value of another type',
      ['places', 'many', '--why', 'x'],
      'places expects a whole number',
    ],
    ['a value the schema refuses', ['places', '0', '--why', 'x'], 'places'],
    [
      'a list that is not JSON',
      ['stands', 'keep', 'a', '--why', 'x'],
      'expects valid JSON',
    ],
    ['a reset with a value', ['places', '3', '--reset', '--why', 'x'], 'takes no value'],
  ])('refuses %s', async (_what, argv, message) => {
    const { folders, run } = program();
    const { code, out, err } = await run(argv);
    expect(code).not.toBe(0);
    expect(out).toBe('');
    expect(err).toContain(message);
    expect(existsSync(join(folders.config, 'settings.json'))).toBe(false);
  });

  test('the command has the name the program gives it', async () => {
    const { settings } = program();
    expect(defineSettingsCommand(settings).name).toBe('settings');
    expect(defineSettingsCommand(settings, { name: 'options' }).name).toBe('options');
  });

  test('a broken file is named', async () => {
    const { folders, run } = program();
    mkdirSync(folders.config, { recursive: true });
    writeFileSync(join(folders.config, 'settings.json'), '{');
    const { code, err } = await run([]);
    expect(code).not.toBe(0);
    expect(err).toContain('settings.json is not JSON');
  });
});
