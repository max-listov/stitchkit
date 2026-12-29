import { afterEach, describe, expect, test } from 'bun:test';
import { ApiError, AppError, createClient } from '../src/entrypoints';
import { followLiveFeed } from '../src/entrypoints/live';
import { createHandler, implement } from '../src/entrypoints/server';
import {
  createSpokenCommands,
  createSpokenCommandsContract,
  type SpokenCommands,
  SpokenManifestSchema,
  type SpokenRevision,
  type SpokenRunInput,
  spokenCommand,
  spokenSlot,
} from '../src/entrypoints/spoken-commands';
import { instanceOf } from './support/narrow';

type Mode = 'eco' | 'fast';
interface Device {
  readonly value: string;
  readonly names: string[];
  readonly modes: Mode[];
  readonly heat?: { min: number; max: number; step?: number; unit: string };
  readonly confirm?: boolean;
}

const MODE_NAMES: Record<Mode, string[]> = {
  eco: ['eco', 'saving'],
  fast: ['fast', 'quick'],
};

const done = (text: string) => ({ code: 'done', text });

function house() {
  const devices: Device[] = [
    { value: 'washer', names: ['dishwasher', 'the washer'], modes: ['eco', 'fast'] },
    { value: 'dryer', names: ['dryer'], modes: ['fast'] },
    {
      value: 'oven',
      names: ['oven'],
      modes: [],
      heat: { min: 50, max: 250, step: 0.1, unit: '°C' },
    },
    { value: 'door', names: ['front door'], modes: [], confirm: true },
  ];
  const calls: unknown[] = [];
  let paused = false;
  const spoken = createSpokenCommands({
    product: 'house',
    about: 'Runs the devices of a home',
    commands: {
      'set-mode': spokenCommand({
        when: 'Starts a programme of a device',
        not: 'Switching the device on or off',
        phrases: ['dishwasher on eco'],
        effect: 'write',
        slots: {
          device: spokenSlot.one({ asks: 'Which device', options: () => devices }),
          mode: spokenSlot.oneOf({
            of: 'device',
            asks: 'Which programme',
            options: (device) =>
              (devices.find(({ value }) => value === device)?.modes ?? []).map(
                (value) => ({
                  value,
                  names: MODE_NAMES[value],
                }),
              ),
          }),
        },
        run: ({ device, mode }) => {
          const chosen: Mode = mode;
          calls.push({ device, chosen });
          return { code: 'mode-set', text: `Mode ${chosen}`, data: { device, mode } };
        },
      }),
      heat: spokenCommand({
        when: 'Sets a temperature',
        phrases: ['oven to 180'],
        effect: 'write',
        slots: {
          device: spokenSlot.one({ asks: 'Which device', options: () => devices }),
          degrees: spokenSlot.numberOf({
            of: 'device',
            asks: 'How hot',
            range: (device) => devices.find(({ value }) => value === device)?.heat,
          }),
        },
        run: ({ device, degrees }) => done(`${device} ${degrees.toFixed(1)}`),
      }),
      open: spokenCommand({
        when: 'Opens something',
        phrases: ['open the door'],
        effect: 'write',
        slots: { what: spokenSlot.one({ asks: 'What', options: () => devices }) },
        run: ({ what }) => done(`${what} is open`),
      }),
      note: spokenCommand({
        when: 'Leaves a note',
        phrases: ['write that dinner is ready'],
        effect: 'write',
        slots: {
          text: spokenSlot.words({ asks: 'What to write' }),
          minutes: spokenSlot.number({
            asks: 'In how many minutes',
            optional: true,
            range: () => ({ min: 1, max: 60, unit: 'minutes' }),
          }),
        },
        run: ({ text, minutes }) =>
          done(`${text} ${minutes === undefined ? 'now' : minutes + 1}`),
      }),
      resume: spokenCommand({
        when: 'Ends the pause',
        phrases: ['go on'],
        effect: 'write',
        confirm: true,
        available: () => paused,
        run: () => done('On again'),
      }),
    },
  });
  return {
    spoken,
    devices,
    calls,
    pause: () => {
      paused = true;
    },
  };
}

const command = (spoken: SpokenCommands, id: string) =>
  spoken.list().commands.find((entry) => entry.id === id);

const refusal = (spoken: SpokenCommands, input: SpokenRunInput) =>
  spoken.run(input).then(
    ({ text }) => ({ text }),
    (error: unknown) => error,
  );

describe('the list', () => {
  test('is data: names, phrases, and what each choice leaves', () => {
    const { spoken } = house();
    const list = spoken.list();
    expect(SpokenManifestSchema.parse(JSON.parse(JSON.stringify(list)))).toEqual(list);
    expect(command(spoken, 'set-mode')).toEqual({
      id: 'set-mode',
      when: 'Starts a programme of a device',
      not: 'Switching the device on or off',
      effect: 'write',
      confirm: false,
      phrases: ['dishwasher on eco'],
      slots: {
        device: {
          kind: 'one',
          asks: 'Which device',
          optional: false,
          // The oven and the door have no programmes, so they are not offered; `modes` is not told.
          options: [
            { value: 'washer', names: ['dishwasher', 'the washer'] },
            { value: 'dryer', names: ['dryer'] },
          ],
        },
        mode: {
          kind: 'one-of',
          asks: 'Which programme',
          optional: false,
          of: 'device',
          options: {
            washer: [
              { value: 'eco', names: ['eco', 'saving'] },
              { value: 'fast', names: ['fast', 'quick'] },
            ],
            dryer: [{ value: 'fast', names: ['fast', 'quick'] }],
          },
        },
      },
    });
  });

  test('follows what is there, and its revision with it', () => {
    const { spoken, devices, pause } = house();
    const before = spoken.list();
    expect(spoken.list().revision).toBe(before.revision);
    expect(command(spoken, 'resume')).toBeUndefined();
    pause();
    expect(command(spoken, 'resume')?.slots).toEqual({});
    const paused = spoken.list().revision;
    expect(paused).not.toBe(before.revision);
    devices.splice(0, 2);
    // Nothing with a programme is left, so nobody can ask for one.
    expect(command(spoken, 'set-mode')).toBeUndefined();
    expect(command(spoken, 'heat')).toBeDefined();
    expect(spoken.list().revision).not.toBe(paused);
  });

  test('leaves out an optional slot with nothing to offer, and keeps the command', () => {
    let rooms: { value: string; names: string[] }[] = [];
    const spoken = createSpokenCommands({
      product: 'player',
      about: 'Plays films',
      commands: {
        join: spokenCommand({
          when: 'Enters a room',
          phrases: ['join'],
          effect: 'write',
          slots: {
            room: spokenSlot.one({
              asks: 'Which room',
              optional: true,
              options: () => rooms,
            }),
            seat: spokenSlot.oneOf({
              asks: 'Which seat',
              of: 'room',
              optional: true,
              options: (room) =>
                room === 'a' ? [{ value: 'front', names: ['front'] }] : [],
            }),
          },
          run: ({ room, seat }) => done(`${room ?? 'the last one'} ${seat ?? 'any'}`),
        }),
      },
    });
    expect(command(spoken, 'join')?.slots).toEqual({});
    rooms = [
      { value: 'a', names: ['A'] },
      { value: 'b', names: ['B'] },
    ];
    expect(Object.keys(command(spoken, 'join')?.slots ?? {})).toEqual(['room', 'seat']);
    expect(command(spoken, 'join')?.slots.seat).toMatchObject({
      options: { a: [{ value: 'front', names: ['front'] }] },
    });
  });

  test('refuses a list with one value twice, as a defect of the product', () => {
    const { spoken, devices } = house();
    devices.push({ value: 'dryer', names: ['second dryer'], modes: ['eco'] });
    expect(() => spoken.list()).toThrow('set-mode.device offers "dryer" twice');
    devices.pop();
    devices.push({ value: 'fan', names: [], modes: ['eco'] });
    expect(() => spoken.list()).toThrow('The spoken commands of "house" cannot be told');
  });
});

describe('a call', () => {
  test('gives the function what was declared and returns what became of it', async () => {
    const { spoken, calls } = house();
    const named = { device: 'washer', mode: 'eco' };
    expect(await spoken.run({ command: 'set-mode', named })).toEqual({
      code: 'mode-set',
      text: 'Mode eco',
      data: { device: 'washer', mode: 'eco' },
    });
    expect(calls).toEqual([{ device: 'washer', chosen: 'eco' }]);
    expect(await refusal(spoken, { command: 'note', named: { text: 'hi' } })).toEqual({
      text: 'hi now',
    });
    expect(
      await refusal(spoken, { command: 'note', named: { text: 'hi', minutes: 5 } }),
    ).toEqual({ text: 'hi 6' });
    // 0.1 steps from 50 do not add up exactly in binary.
    expect(
      await refusal(spoken, {
        command: 'heat',
        named: { device: 'oven', degrees: 180.7 },
      }),
    ).toEqual({ text: 'oven 180.7' });
  });

  test('is refused with a code when the list has moved on', async () => {
    const { spoken, devices, calls } = house();
    const input = { command: 'set-mode', named: { device: 'washer', mode: 'eco' } };
    devices.shift();
    expect(await refusal(spoken, input)).toMatchObject({
      code: 'SPOKEN_NAME_GONE',
      details: { command: 'set-mode', slot: 'device', value: 'washer' },
    });
    devices.shift();
    expect(await refusal(spoken, input)).toMatchObject({
      code: 'SPOKEN_COMMAND_GONE',
      details: { command: 'set-mode' },
    });
    expect(await refusal(spoken, { command: 'fly' })).toMatchObject({
      code: 'SPOKEN_COMMAND_GONE',
    });
    expect(await refusal(spoken, { command: 'resume' })).toMatchObject({
      code: 'SPOKEN_COMMAND_GONE',
    });
    expect(calls).toEqual([]);
  });

  test.each([
    [
      'set-mode',
      { device: 'dryer', mode: 'eco' },
      { code: 'SPOKEN_NAME_GONE', details: { slot: 'mode', value: 'eco' } },
    ],
    [
      'heat',
      { device: 'oven', degrees: 251 },
      {
        code: 'SPOKEN_NUMBER_REFUSED',
        details: {
          slot: 'degrees',
          value: 251,
          min: 50,
          max: 250,
          step: 0.1,
          unit: '°C',
        },
      },
    ],
    ['heat', { device: 'oven', degrees: 60.05 }, { code: 'SPOKEN_NUMBER_REFUSED' }],
    ['note', { text: 'hi', minutes: 0 }, { code: 'SPOKEN_NUMBER_REFUSED' }],
    ['heat', { device: 'oven' }, { details: { slot: 'degrees', problem: 'missing' } }],
    ['heat', { device: 'oven', degrees: 'hot' }, { details: { problem: 'wrong-type' } }],
    ['note', { text: 5 }, { details: { slot: 'text', problem: 'wrong-type' } }],
    [
      'note',
      { text: 'hi', to: 'Ann' },
      { details: { slot: 'to', problem: 'unknown-slot' } },
    ],
    ['set-mode', { mode: 'eco' }, { details: { slot: 'device', problem: 'missing' } }],
  ])('%s with %j is refused', async (id, named, expected) => {
    const { spoken, calls } = house();
    expect(await refusal(spoken, { command: id, named })).toMatchObject(expected);
    expect(calls).toEqual([]);
  });

  test('an optional slot that depends on one left out has nothing to name', async () => {
    const spoken = createSpokenCommands({
      product: 'player',
      about: 'Plays films',
      commands: {
        join: spokenCommand({
          when: 'Enters a room',
          phrases: ['join'],
          effect: 'write',
          slots: {
            room: spokenSlot.one({
              asks: 'Which room',
              optional: true,
              options: () => [{ value: 'a', names: ['A'] }],
            }),
            seat: spokenSlot.oneOf({
              asks: 'Which seat',
              of: 'room',
              optional: true,
              options: () => [{ value: 'front', names: ['front'] }],
            }),
          },
          run: () => done('In'),
        }),
      },
    });
    expect(
      await refusal(spoken, { command: 'join', named: { seat: 'front' } }),
    ).toMatchObject({
      code: 'SPOKEN_NAMING_INVALID',
      details: { slot: 'seat', problem: 'nothing-to-name' },
    });
  });

  test('waits for a person when the command or the thing named says so', async () => {
    const { spoken, pause } = house();
    pause();
    for (const input of [
      { command: 'resume' },
      { command: 'open', named: { what: 'door' } },
    ]) {
      expect(await spoken.run(input).catch((error: unknown) => error)).toMatchObject({
        code: 'CONFIRMATION_REQUIRED',
      });
      expect((await spoken.run({ ...input, confirmed: true })).code).toBe('done');
    }
    expect(await refusal(spoken, { command: 'open', named: { what: 'oven' } })).toEqual({
      text: 'oven is open',
    });
  });
});

describe('the declaration', () => {
  test('a mistake in it does not typecheck', () => {
    const options = () => [{ value: 'a', names: ['A'] }];
    const base = { when: 'Does it', phrases: ['do it'], effect: 'write' } as const;
    const device = spokenSlot.one({ asks: 'Which', options });
    spokenCommand({
      ...base,
      slots: { device },
      // @ts-expect-error — there is no slot of that name
      run: ({ devise }) => done(`${devise}`),
    });
    spokenCommand({
      ...base,
      slots: { level: spokenSlot.number({ asks: 'How much', range: () => undefined }) },
      // @ts-expect-error — a number is not text
      run: ({ level }) => done(level.toUpperCase()),
    });
    spokenCommand({
      ...base,
      slots: { text: spokenSlot.words({ asks: 'What', optional: true }) },
      // @ts-expect-error — it may have been left out
      run: ({ text }) => done(text.toUpperCase()),
    });
    spokenCommand({
      ...base,
      slots: { device },
      // @ts-expect-error — an answer is a code with its text, not the text alone
      run: ({ device }) => device,
    });
  });

  test('a slot can only depend on a required slot of names', () => {
    const base = {
      when: 'Does it',
      phrases: ['do it'],
      effect: 'write',
      run: () => done('Done'),
    } as const;
    const options = () => [{ value: 'a', names: ['A'] }];
    const mode = spokenSlot.oneOf({ of: 'device', asks: 'Which', options });
    const made = (command: ReturnType<typeof spokenCommand>) => () =>
      createSpokenCommands({
        product: 'p',
        about: 'a',
        commands: { set: command },
      });
    expect(
      made(
        spokenCommand({
          ...base,
          // @ts-expect-error — `device` is not a slot of this command
          slots: { mode },
        }),
      ),
    ).toThrow('slot "mode" depends on "device"');
    expect(
      made(
        spokenCommand({
          ...base,
          // @ts-expect-error — words decide nothing
          slots: { device: spokenSlot.words({ asks: 'What' }), mode },
        }),
      ),
    ).toThrow('has to be a slot made by spokenSlot.one');
    expect(
      made(
        spokenCommand({
          ...base,
          slots: {
            device: spokenSlot.one({ asks: 'Which', optional: true, options }),
            // @ts-expect-error — the mode is required and the device is not
            mode,
          },
        }),
      ),
    ).toThrow('has to be required too');
    const narrow = spokenSlot.oneOf({
      of: 'device',
      asks: 'Which',
      options: (_: 'b') => [],
    });
    const a = spokenSlot.one({
      asks: 'Which',
      options: () => [{ value: 'a', names: ['A'] }],
    });
    // @ts-expect-error — the modes are declared for another device than the one offered
    spokenCommand({ ...base, slots: { device: a, mode: narrow } });
  });

  test('an id or phrases no reader could take are refused where they are declared', () => {
    const made = (id: string, phrases: string[]) => () =>
      createSpokenCommands({
        product: 'p',
        about: 'a',
        commands: {
          [id]: spokenCommand({
            when: 'Does it',
            phrases,
            effect: 'read',
            run: () => done('Done'),
          }),
        },
      });
    expect(made('Not an id', ['do it'])).toThrow('expected an id');
    expect(made('plain', [])).toThrow('command "plain" cannot be told: phrases');
    expect(made('plain', ['do it'])).not.toThrow();
  });
});

describe('over HTTP', () => {
  const closing: (() => unknown)[] = [];
  afterEach(async () => {
    for (const close of closing.splice(0)) await close();
  });

  function serve() {
    const home = house();
    const contract = createSpokenCommandsContract({ scope: 'public' });
    const handler = createHandler({
      services: [implement(contract, home.spoken.handlers)],
    });
    const api = createClient(contract, {
      baseUrl: 'http://house',
      fetch: (input, init) => handler(new Request(input, init)),
    });
    closing.push(() => home.spoken.close());
    return { ...home, api };
  }

  test('a reader lists, runs, confirms and reads a refusal by its code', async () => {
    const { spoken, api } = serve();
    expect(await api.list()).toEqual(spoken.list());
    expect(
      await api.run({
        command: 'set-mode',
        named: { device: 'dryer', mode: 'fast' },
      }),
    ).toEqual({
      code: 'mode-set',
      text: 'Mode fast',
      data: { device: 'dryer', mode: 'fast' },
    });
    const gone = await api
      .run({ command: 'open', named: { what: 'window' } })
      .catch((error: unknown) => error);
    expect(instanceOf(gone, ApiError)).toMatchObject({
      code: 'SPOKEN_NAME_GONE',
      status: 404,
      details: { command: 'open', slot: 'what', value: 'window' },
    });
    const door = { command: 'open', named: { what: 'door' } };
    expect(await api.run(door).catch((error: unknown) => error)).toMatchObject({
      code: 'CONFIRMATION_REQUIRED',
      status: 409,
    });
    expect(await api.run({ ...door, confirmed: true })).toEqual({
      code: 'done',
      text: 'door is open',
    });
  });

  test('a refusal of the product arrives as it was made, and a defect does not', async () => {
    const thrown: Record<string, () => Error> = {
      locked: () =>
        new AppError('PHONE_LOCKED', {
          status: 409,
          message: 'The phone is locked',
          details: { since: 'morning' },
        }),
      defect: () => new Error('password in /etc/house'),
    };
    const spoken = createSpokenCommands({
      product: 'phone',
      about: 'A phone',
      commands: Object.fromEntries(
        Object.entries(thrown).map(([id, make]) => [
          id,
          spokenCommand({
            when: 'Opens an app',
            phrases: ['open the camera'],
            effect: 'write',
            slots: {},
            run: () => {
              throw make();
            },
          }),
        ]),
      ),
    });
    closing.push(() => spoken.close());
    const contract = createSpokenCommandsContract({ scope: 'public' });
    const handler = createHandler({
      services: [implement(contract, spoken.handlers)],
    });
    const api = createClient(contract, {
      baseUrl: 'http://phone',
      fetch: (input, init) => handler(new Request(input, init)),
    });
    const refused = (command: string) =>
      api.run({ command, named: {} }).catch((error: unknown) => error);
    const locked = instanceOf(await refused('locked'), ApiError);
    expect(locked).toMatchObject({
      code: 'PHONE_LOCKED',
      status: 409,
      message: 'The phone is locked',
      details: { since: 'morning' },
    });
    // Its details have no type a reader could rely on, so it is not among the declared ones.
    expect(api.run.refusal(locked)).toBeUndefined();
    const defect = instanceOf(await refused('defect'), ApiError);
    expect(defect).toMatchObject({ code: 'INTERNAL_SERVER_ERROR', status: 500 });
    expect(JSON.stringify(defect) + defect.message).not.toContain('password');
  });

  test('every watcher hears of a new list, once, and of nothing else', async () => {
    const { spoken, devices, api } = serve();
    const watcher = () => {
      const heard: string[] = [];
      const follower = followLiveFeed<SpokenRevision, SpokenRevision>({
        open: (signal) => api.watch.withOptions({ signal }),
        apply: (_, next) => next,
      });
      follower.subscribe(() => {
        const { state } = follower.getSnapshot();
        if (state && heard.at(-1) !== state.revision) heard.push(state.revision);
      });
      closing.push(() => follower.close());
      return { heard, follower };
    };
    const early = watcher();
    await early.follower.ready();
    const first = spoken.list().revision;
    spoken.changed();
    devices.pop();
    // Opens after the change and before the product says so: the early one still has to hear it.
    const late = watcher();
    await late.follower.ready();
    spoken.changed();
    const second = spoken.list().revision;
    devices.pop();
    spoken.changed();
    const third = spoken.list().revision;
    const deadline = Date.now() + 3_000;
    while (
      (early.heard.at(-1) !== third || late.heard.at(-1) !== third) &&
      Date.now() < deadline
    )
      await Bun.sleep(5);
    expect(early.heard.filter((revision) => revision !== second)).toEqual([first, third]);
    expect(late.heard.at(-1)).toBe(third);
  });
});
