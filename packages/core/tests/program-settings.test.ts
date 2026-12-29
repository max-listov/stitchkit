/** The folders and the settings of a program. → ADR 0393 */
import { afterEach, describe, expect, test } from 'bun:test';
import {
  chmodSync,
  chownSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir, userInfo } from 'node:os';
import { join } from 'node:path';
import { inspect } from 'node:util';
import { z } from 'zod';
import { secret } from '../src/entrypoints/env';
import {
  type DefineSettingsOptions,
  defineSettings,
  programFolders,
  SettingsError,
} from '../src/entrypoints/program';
import { makeProgramFolder } from '../src/program/folders';
import { instanceOf } from './support/narrow';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
function place(kind: 'user' | 'machine' = 'user') {
  const root = mkdtempSync(join(tmpdir(), 'stitchkit-program-'));
  roots.push(root);
  return { root, folders: programFolders({ name: 'notes', kind, root }) };
}

const schemas = {
  places: { schema: z.int().min(1), default: 2, changes: 'How many runs go at once' },
  memory: { schema: z.int().min(1), default: 1000, changes: 'Memory for the runs' },
  priorities: {
    schema: z.record(z.string(), z.int().min(1).max(100)),
    default: {},
    changes: 'Which project goes first',
  },
  token: {
    schema: secret(z.string().min(8)).optional(),
    changes: 'The key of the hub',
    restart: true,
  },
};
type Shape = {
  places: typeof schemas.places.schema;
  memory: typeof schemas.memory.schema;
  priorities: typeof schemas.priorities.schema;
  token: typeof schemas.token.schema;
};
function notes(
  folders = place().folders,
  extra: Partial<Pick<DefineSettingsOptions<Shape>, 'confirm'>> = {},
) {
  return defineSettings({ folders, settings: schemas, ...extra });
}
const why = { why: 'the test', by: 'tester' };
const fileOf = (folders: { config: string }) => join(folders.config, 'settings.json');

async function refusal(run: Promise<unknown>): Promise<SettingsError> {
  return instanceOf(
    await run.then(
      () => undefined,
      (error: unknown) => error,
    ),
    SettingsError,
  );
}

/** A program that kept `machine.json` before it had settings, with more in it than settings. */
function machineJson(kind: 'user' | 'machine' = 'user', mode = 0o600) {
  const { folders } = place(kind);
  mkdirSync(folders.config, { recursive: true });
  const path = join(folders.config, 'machine.json');
  writeFileSync(path, '{"name":"attic","places":5,"nodes":["a","b"]}', { mode });
  chmodSync(path, mode);
  const settings = (extra: Partial<Pick<DefineSettingsOptions<Shape>, 'confirm'>> = {}) =>
    defineSettings({ folders, file: 'machine.json', settings: schemas, ...extra });
  return { folders, path, settings, held: () => JSON.parse(readFileSync(path, 'utf8')) };
}

describe('programFolders', () => {
  test('a user program has the same folders on Linux and on a Mac', () => {
    const folders = programFolders({
      name: 'notes',
      kind: 'user',
      root: '/home/example-user',
    });
    expect({ ...folders, socket: folders.socket('a.sock') }).toEqual({
      name: 'notes',
      kind: 'user',
      config: '/home/example-user/.config/notes',
      data: '/home/example-user/.local/share/notes',
      state: '/home/example-user/.local/state/notes',
      cache: '/home/example-user/.cache/notes',
      libexec: '/home/example-user/.local/libexec',
      socket: '/home/example-user/.local/state/notes/a.sock',
    });
  });

  test('a machine service has one folder a kind, named on every system', () => {
    const { config, data, state, cache, libexec } = programFolders({
      name: 'notes',
      kind: 'machine',
    });
    expect({ config, data, state, cache, libexec }).toEqual({
      config: '/etc/notes',
      data: '/var/lib/notes',
      state: '/var/lib/notes/state',
      cache: '/var/cache/notes',
      libexec: '/usr/local/lib/notes',
    });
  });

  test('a Mac names the folders of a Linux machine and makes them only under a root of its own', () => {
    const { root, folders } = place('machine');
    const real = programFolders({ name: 'notes', kind: 'machine' });
    const here = process.platform;
    Object.defineProperty(process, 'platform', { value: 'darwin' });
    try {
      expect(programFolders({ name: 'notes', kind: 'machine' }).data).toBe(
        '/var/lib/notes',
      );
      const made = join(root, 'made');
      expect(() => makeProgramFolder(real, made)).toThrow('a folder of a Linux machine');
      expect(existsSync(made)).toBe(false);
      makeProgramFolder(folders, folders.data);
      expect(statSync(folders.data).mode & 0o777).toBe(0o755);
    } finally {
      Object.defineProperty(process, 'platform', { value: here });
    }
  });

  test('the home is HOME, except the folder of another account, and XDG_* is not read', () => {
    const own = mkdtempSync(join(tmpdir(), 'sk-home-'));
    roots.push(own);
    const configOf = (env: Record<string, string>) =>
      Bun.spawnSync(
        [
          process.execPath,
          '-e',
          `const { programFolders } = await import(${JSON.stringify(join(import.meta.dir, '../src/entrypoints/program.ts'))});
         console.log(programFolders({ name: 'notes', kind: 'user' }).config)`,
        ],
        // Bun keeps its cache in HOME, and a relative one starts where the process runs.
        { cwd: own, env: { PATH: process.env.PATH, XDG_CONFIG_HOME: '/xdg', ...env } },
      )
        .stdout.toString()
        .trim();
    const account = join(
      Bun.spawnSync(['node', '-p', 'require("os").userInfo().homedir'], {
        env: { PATH: process.env.PATH },
      })
        .stdout.toString()
        .trim(),
      '.config/notes',
    );
    expect(configOf({ HOME: own })).toBe(join(own, '.config/notes'));
    // One that is still to be made must not lead to the real files either.
    expect(configOf({ HOME: join(own, 'new') })).toBe(join(own, 'new/.config/notes'));
    expect(configOf({})).toBe(account);
    expect(configOf({ HOME: 'relative' })).toBe(account);
    // As under `sudo` on a Mac, where HOME stays that of the person.
    const isRoot = process.getuid?.() === 0;
    if (isRoot) chownSync(own, 12_345, 12_345);
    expect(configOf({ HOME: isRoot ? own : '/' })).toBe(account);
  });

  test('a name that is not one folder and a socket that is too long are refused', () => {
    for (const name of ['', '../up', 'a/b', '.hidden', 'Big'])
      expect(() => programFolders({ name, kind: 'user', root: '/r' })).toThrow(
        'the name of a program',
      );
    const folders = programFolders({
      name: 'notes',
      kind: 'user',
      root: `/${'r'.repeat(80)}`,
    });
    expect(() => folders.socket('agent.sock')).toThrow('exceeding the 103-byte');
  });
});

describe('defineSettings', () => {
  test('a value nobody set is the default, and reading makes nothing', () => {
    const { folders } = place();
    const { places, priorities, token } = notes(folders).read();
    expect({ places, priorities, token }).toEqual({
      places: 2,
      priorities: {},
      token: undefined,
    });
    expect(existsSync(folders.config)).toBe(false);
  });

  test('changes are written together, read back and remembered', async () => {
    const { folders } = place();
    const settings = notes(folders);
    const outcome = await settings.change(
      [
        { name: 'places', value: 3 },
        { name: 'priorities', key: 'wire.service', value: 10 },
      ],
      why,
    );
    expect(outcome).toEqual({
      changed: [
        { name: 'places', from: 2, to: 3 },
        { name: 'priorities', key: 'wire.service', to: 10, from: undefined },
      ],
      warnings: [],
    });
    expect(JSON.parse(readFileSync(fileOf(folders), 'utf8'))).toEqual({
      places: 3,
      priorities: { 'wire.service': 10 },
    });
    const [places] = notes(folders).list();
    expect(places).toMatchObject({
      name: 'places',
      set: true,
      value: 3,
      default: 2,
      last: { by: 'tester', why: 'the test', from: 2, to: 3 },
    });
  });

  test('a reset takes one entry away, or the whole value', async () => {
    const settings = notes();
    await settings.change([{ name: 'priorities', value: { a: 1, b: 2 } }], why);
    await settings.change([{ name: 'priorities', key: 'a', reset: true }], why);
    expect(settings.read().priorities).toEqual({ b: 2 });
    await settings.change([{ name: 'priorities', reset: true }], why);
    expect(settings.list().find(({ name }) => name === 'priorities')?.set).toBe(false);
  });

  test('one refused change leaves all of them out', async () => {
    const { folders } = place();
    const settings = notes(folders);
    const error = await refusal(
      settings.change(
        [
          { name: 'places', value: 3 },
          { name: 'memory', value: 0 },
        ],
        why,
      ),
    );
    expect(error.code).toBe('REFUSED');
    expect(error.message).toMatch(/^memory: Too small/);
    expect(existsSync(fileOf(folders))).toBe(false);
  });

  test('a check sees every value as it will be, warns or refuses', async () => {
    const { folders } = place();
    const seen: unknown[] = [];
    const settings = defineSettings({
      folders,
      settings: {
        ...schemas,
        places: {
          ...schemas.places,
          check: async (value, { memory }) => {
            seen.push([value, memory]);
            if (value > 9) return { refuse: 'the machine has room for 9' };
            return value > 5 ? { warn: 'runs will wait for memory' } : undefined;
          },
        },
      },
    });
    const change = (value: number) => [
      { name: 'places' as const, value },
      { name: 'memory' as const, value: 7000 },
    ];
    expect((await settings.change(change(6), why)).warnings).toEqual([
      'places: runs will wait for memory',
    ]);
    expect(seen).toEqual([[6, 7000]]);
    expect((await refusal(settings.change(change(10), why))).message).toBe(
      'places: the machine has room for 9',
    );
    expect(settings.read().places).toBe(6);
  });

  test('plan checks a change and writes nothing', async () => {
    const { folders } = place();
    const settings = notes(folders);
    expect((await settings.plan([{ name: 'places', value: 4 }])).changed).toEqual([
      { name: 'places', from: 2, to: 4 },
    ]);
    expect((await refusal(settings.plan([{ name: 'places', value: 0 }]))).code).toBe(
      'REFUSED',
    );
    expect(existsSync(folders.config)).toBe(false);
  });

  test('changes made at the same time are all kept', async () => {
    const { folders } = place();
    const names = Array.from({ length: 12 }, (_, index) => `p${index}`);
    await Promise.all(
      names.map((key) =>
        notes(folders).change([{ name: 'priorities', key, value: 5 }], why),
      ),
    );
    expect(Object.keys(notes(folders).read().priorities).sort()).toEqual(
      [...names].sort(),
    );
  });

  test('a program that did not take the value gets the one before it back', async () => {
    const { folders } = place();
    await notes(folders).change([{ name: 'places', value: 3 }], why);
    const before = readFileSync(fileOf(folders), 'utf8');
    const settings = notes(folders, {
      confirm: ({ places }) => `the service works with 3 places, not ${places}`,
    });
    const error = await refusal(settings.change([{ name: 'places', value: 4 }], why));
    expect(error.code).toBe('NOT_WRITTEN');
    expect(error.message).toContain('the service works with 3 places, not 4');
    expect(readFileSync(fileOf(folders), 'utf8')).toBe(before);
    expect(settings.list()[0]?.last?.to).toBe(3);
  });

  test('a program that reads another folder than was written gets a refusal', async () => {
    const { root, folders } = place();
    const written = fileOf(folders);
    const settings = notes({
      ...folders,
      get config() {
        return existsSync(written) ? join(root, 'another') : folders.config;
      },
    });
    const error = await refusal(settings.change([{ name: 'places', value: 3 }], why));
    expect(error.code).toBe('NOT_WRITTEN');
    expect(error.message).toContain('does not hold the new value of places');
    expect(existsSync(written)).toBe(false);
  });

  test('a change that cannot be remembered is not made', async () => {
    const { folders } = place();
    await notes(folders).change([{ name: 'places', value: 3 }], why);
    // The journal cannot be written, so the change cannot be remembered.
    const journal = join(folders.state, 'settings-journal.json');
    rmSync(journal);
    mkdirSync(journal);
    const error = await refusal(
      notes(folders).change([{ name: 'places', value: 6 }], why),
    );
    expect(error.code).toBe('NOT_WRITTEN');
    expect(notes(folders).read().places).toBe(3);
  });

  test('names of another version stay in the file, and a bad value closes only itself', async () => {
    const { folders } = place();
    mkdirSync(folders.config, { recursive: true });
    writeFileSync(fileOf(folders), '{"future":{"a":1},"places":"many","memory":500}');
    const settings = notes(folders);
    const values = settings.read();
    expect(values.memory).toBe(500);
    expect(() => values.places).toThrow('places');
    expect(settings.list()[0]).toMatchObject({ name: 'places', set: true });
    expect(settings.list()[0]?.problem).toContain('expected');
    await settings.change([{ name: 'places', value: 7 }], why);
    expect(JSON.parse(readFileSync(fileOf(folders), 'utf8'))).toEqual({
      future: { a: 1 },
      places: 7,
      memory: 500,
    });
  });

  test('a broken file is refused, not read as the defaults', async () => {
    const { folders } = place();
    mkdirSync(folders.config, { recursive: true });
    for (const text of ['{"token":"s3cret-s3cret"', '[]', '{"__proto__":{}}']) {
      writeFileSync(fileOf(folders), text);
      const error = instanceOf(
        (() => {
          try {
            return notes(folders).read();
          } catch (thrown) {
            return thrown;
          }
        })(),
        SettingsError,
      );
      expect(error.code).toBe('BROKEN_FILE');
      expect(error.message).not.toContain('s3cret');
      expect(
        (await refusal(notes(folders).change([{ name: 'places', value: 3 }], why))).code,
      ).toBe('BROKEN_FILE');
      expect(readFileSync(fileOf(folders), 'utf8')).toBe(text);
    }
  });

  test('the value of a secret is in its file and nowhere else', async () => {
    const { folders } = place();
    const settings = notes(folders);
    const outcome = await settings.change(
      [{ name: 'token', value: 's3cret-s3cret' }],
      why,
    );
    expect(outcome.changed).toEqual([{ name: 'token', secret: true, restart: true }]);
    const bad = await refusal(settings.change([{ name: 'token', value: 's3cret' }], why));
    const values = settings.read();
    expect(values.token).toBe('s3cret-s3cret');
    const journal = readFileSync(join(folders.state, 'settings-journal.json'), 'utf8');
    expect(journal).toContain('"token"');
    for (const text of [
      JSON.stringify(outcome),
      JSON.stringify(settings.list()),
      JSON.stringify(values),
      inspect(values),
      bad.message,
      journal,
    ])
      expect(text).not.toContain('s3cret');
  });

  test('files of an account are closed; those of a machine are read by everybody', async () => {
    const mode = (path: string) => statSync(path).mode & 0o777;
    const user = place().folders;
    await notes(user).change([{ name: 'places', value: 3 }], why);
    expect([mode(user.config), mode(fileOf(user)), mode(user.state)]).toEqual([
      0o700, 0o600, 0o700,
    ]);
    const machine = place('machine').folders;
    const { places } = schemas;
    await defineSettings({ folders: machine, settings: { places } }).change(
      [{ name: 'places', value: 3 }],
      why,
    );
    expect([mode(machine.config), mode(fileOf(machine))]).toEqual([0o755, 0o644]);
    const secrets = place('machine').folders;
    await notes(secrets).change([{ name: 'places', value: 3 }], why);
    expect(mode(fileOf(secrets))).toBe(0o600);
  });

  test('a change says why, and what is there already is not written again', async () => {
    const { folders } = place();
    const settings = notes(folders);
    expect(
      (await refusal(settings.change([{ name: 'places', value: 3 }], { why: ' ' }))).code,
    ).toBe('REFUSED');
    await settings.change([{ name: 'places', value: 3 }], { why: 'first' });
    expect(settings.list()[0]?.last?.by).toContain(userInfo().username);
    expect((await settings.change([{ name: 'places', value: 3 }], why)).changed).toEqual(
      [],
    );
    expect(settings.list()[0]?.last?.why).toBe('first');
  });

  test('a default that its own schema refuses is an error of the program', () => {
    expect(() =>
      defineSettings({
        folders: place().folders,
        settings: { places: { schema: z.int().min(1), default: 0, changes: 'Runs' } },
      }),
    ).toThrow('places');
  });

  test.if(process.getuid?.() !== 0)(
    'a file that may not be read is not the defaults',
    async () => {
      const { folders } = place();
      await notes(folders).change([{ name: 'places', value: 3 }], why);
      chmodSync(folders.config, 0o000);
      expect(() => notes(folders).read()).toThrow('cannot be read');
      chmodSync(folders.config, 0o700);
    },
  );
});

describe('settings in the file a program already has', () => {
  test('the values are read from it and written to it, beside what it held', async () => {
    const { folders, path, settings, held } = machineJson();
    expect(settings().read().places).toBe(5);
    expect(settings().list()[0]).toMatchObject({ name: 'places', set: true, value: 5 });
    const { changed } = await settings().change([{ name: 'places', value: 7 }], why);
    expect(changed).toEqual([{ name: 'places', from: 5, to: 7 }]);
    expect(held()).toEqual({ name: 'attic', places: 7, nodes: ['a', 'b'] });
    expect(existsSync(fileOf(folders))).toBe(false);

    const before = readFileSync(path, 'utf8');
    const refused = settings({ confirm: () => 'the service did not take it' });
    const error = await refusal(refused.change([{ name: 'places', value: 9 }], why));
    expect(error.code).toBe('NOT_WRITTEN');
    expect(readFileSync(path, 'utf8')).toBe(before);
    expect(existsSync(fileOf(folders))).toBe(false);

    writeFileSync(path, '{');
    expect(() => settings().read()).toThrow('machine.json is not JSON');
  });

  test('what is no setting changes in turn with the settings, and nothing is lost', async () => {
    const { settings, held } = machineJson();
    const keys = Array.from({ length: 8 }, (_, index) => `n${index}`);
    await Promise.all(
      keys.flatMap((key) => [
        settings().change([{ name: 'priorities', key, value: 5 }], why),
        settings().changeOthers(async (others) => {
          await Bun.sleep(1);
          return { ...others, [key]: true };
        }),
      ]),
    );
    expect(Object.keys(settings().read().priorities).sort()).toEqual(keys);
    expect(held()).toMatchObject({
      name: 'attic',
      places: 5,
      ...Object.fromEntries(keys.map((key) => [key, true])),
    });
  });

  test('what is no setting can be taken away, and a setting cannot be slipped in', async () => {
    const { path, settings, held } = machineJson();
    await settings().changeOthers((others) => {
      expect(others).toEqual({ name: 'attic', nodes: ['a', 'b'] });
      return { name: 'cellar' };
    });
    expect(Object.entries(held())).toEqual([
      ['name', 'cellar'],
      ['places', 5],
    ]);
    const before = readFileSync(path, 'utf8');
    const slipped = await refusal(settings().changeOthers(() => ({ places: 1 })));
    expect(slipped.code).toBe('REFUSED');
    expect(slipped.message).toContain('places');
    const failed = settings().changeOthers(() => Promise.reject(new Error('no name')));
    await expect(failed).rejects.toThrow('no name');
    const { ino } = statSync(path);
    await settings().changeOthers((others) => others);
    expect(statSync(path).ino).toBe(ino);
    expect(readFileSync(path, 'utf8')).toBe(before);
  });

  test('a file that is closed to others stays closed', async () => {
    const mode = (path: string) => statSync(path).mode & 0o777;
    const { places } = schemas;
    for (const [held, after] of [
      [0o600, 0o600],
      [0o640, 0o640],
      [0o666, 0o644],
    ] as const) {
      const { folders, path } = machineJson('machine', held);
      const settings = defineSettings({
        folders,
        file: 'machine.json',
        settings: { places },
      });
      await settings.change([{ name: 'places', value: 3 }], why);
      expect(mode(path)).toBe(after);
      await settings.changeOthers(() => ({}));
      expect(mode(path)).toBe(after);
    }
  });

  test('a file outside the config folder is refused', () => {
    const { folders } = place();
    for (const file of [
      '',
      '.',
      '..',
      '../machine.json',
      'a/b.json',
      '/etc/a.json',
      'a\\b',
    ])
      expect(() => defineSettings({ folders, file, settings: schemas })).toThrow(
        'a name inside the config folder',
      );
  });
});

/** Compile-time: a name and its value go together. */
export const typeFixtures = () => {
  const settings = notes();
  // @ts-expect-error — a setting that does not exist
  void settings.change([{ name: 'place', value: 1 }], why);
  // @ts-expect-error — a value of another setting
  void settings.change([{ name: 'places', value: 'many' }], why);
  // @ts-expect-error — one value has no entries
  void settings.change([{ name: 'places', key: 'a', value: 1 }], why);
  // @ts-expect-error — an entry of another type
  void settings.change([{ name: 'priorities', key: 'a', value: 'x' }], why);
};
