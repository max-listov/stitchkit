/** The file a program puts in the list of a machine when it is installed. */
import { afterEach, beforeEach, expect, test } from 'bun:test';
import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PROGRAM_CONTRACT, ProgramRegistrationSchema } from '../src/entrypoints/products';
import { registerProgram, unregisterProgram } from '../src/entrypoints/products/install';
import { shaped } from './support/narrow';

let machine: string;
beforeEach(() => {
  machine = mkdtempSync(join(tmpdir(), 'programs-'));
});
afterEach(() => rmSync(machine, { recursive: true, force: true }));

const PROGRAM = '/opt/studio/bin/studio';
const place = () => ({ directory: join(machine, 'programs'), id: 'studio' });
const entry = { name: 'Studio', command: [PROGRAM] };

test('an installation puts one file, a second one renews it, a removal takes it away', () => {
  expect(registerProgram(place(), entry)).toEqual({ status: 'registered' });
  expect(registerProgram(place(), entry)).toEqual({ status: 'unchanged' });
  expect(registerProgram(place(), { ...entry, name: 'Studio 2' })).toEqual({
    status: 'registered',
  });
  expect(readdirSync(place().directory)).toEqual(['studio.json']);
  const file = join(place().directory, 'studio.json');
  expect(
    shaped(JSON.parse(readFileSync(file, 'utf8')), ProgramRegistrationSchema),
  ).toEqual({
    name: 'Studio 2',
    command: [PROGRAM],
  });
  expect(statSync(file).mode & 0o777).toBe(0o600);
  expect(unregisterProgram(place(), PROGRAM)).toEqual({ status: 'removed' });
  expect(unregisterProgram(place(), PROGRAM)).toEqual({ status: 'absent' });
});

test('a program installed before the one that reads the list waits there for it', () => {
  const reader = join(machine, 'config', 'reader');
  const early = { directory: join(reader, 'programs'), id: 'studio' };
  expect(registerProgram(early, entry)).toEqual({ status: 'registered' });
  expect(readdirSync(early.directory)).toEqual(['studio.json']);
  expect(statSync(reader).mode & 0o777).toBe(0o700);
  // Nothing of it stays on a machine where the reader never came.
  expect(unregisterProgram(early, PROGRAM)).toEqual({ status: 'removed' });
  expect(readdirSync(join(machine, 'config'))).toEqual([]);
});

test('a removal leaves the folder to the others that are in it', () => {
  const reader = join(machine, 'reader');
  const directory = join(reader, 'programs');
  registerProgram({ directory, id: 'studio' }, entry);
  registerProgram(
    { directory, id: 'player' },
    { name: 'Player', command: ['/opt/player'] },
  );
  writeFileSync(join(reader, 'machine.json'), '{}');
  unregisterProgram({ directory, id: 'studio' }, PROGRAM);
  expect(readdirSync(directory)).toEqual(['player.json']);
  unregisterProgram({ directory, id: 'player' }, '/opt/player');
  expect(readdirSync(reader)).toEqual(['machine.json']);
});

test('the file of another installation stays', () => {
  registerProgram(place(), { ...entry, command: ['/usr/local/bin/studio'] });
  expect(unregisterProgram(place(), PROGRAM)).toEqual({ status: 'of-another' });
  expect(readdirSync(place().directory)).toEqual(['studio.json']);
});

test('a list that cannot be written is an answer with its reason, for both', () => {
  // A file where the folder should be refuses everybody, an administrator too.
  writeFileSync(place().directory, 'not a folder');
  const file = join(place().directory, 'studio.json');
  const failed = {
    status: 'failed' as const,
    reason: `the list of programs was not changed, ${file}: ENOTDIR`,
  };
  expect(registerProgram(place(), entry)).toEqual(failed);
  expect(unregisterProgram(place(), PROGRAM)).toEqual(failed);
});

test('a program without its whole path, and a name that leaves the folder, are refused', () => {
  expect(() => registerProgram(place(), { ...entry, command: ['studio'] })).toThrow(
    'whole path',
  );
  expect(() => registerProgram({ ...place(), id: '../studio' }, entry)).toThrow(
    'product id',
  );
  expect(() => registerProgram({ directory: 'programs', id: 'studio' }, entry)).toThrow(
    'whole path',
  );
});

test('a program with a socket gets the number of the contract, and its other words are kept', () => {
  const words = {
    app: 'com.example.studio',
    brand: 'telegram',
    project: 'studio',
    tells: ['machines'],
    service: '/run/studio/service.json',
    capabilities: ['pictures', 'ask.grant'],
  };
  const read = () =>
    shaped(
      JSON.parse(readFileSync(join(place().directory, 'studio.json'), 'utf8')),
      ProgramRegistrationSchema,
    );
  registerProgram(place(), { ...entry, ...words });
  expect(read()).toEqual({ ...entry, ...words });
  registerProgram(place(), { ...entry, ...words, socket: '/run/studio.sock' });
  expect(read()).toEqual({
    ...entry,
    ...words,
    socket: '/run/studio.sock',
    contract: PROGRAM_CONTRACT,
  });
  expect(() => registerProgram(place(), { ...entry, app: 'studio' })).toThrow('bundle');
  for (const brand of ['', 'Telegram', '-a', 'a b', 'a'.repeat(41)])
    expect(() => registerProgram(place(), { ...entry, brand })).toThrow('lower case');
});

test('a file with a socket from before the contract still belongs to its program', () => {
  registerProgram(place(), entry);
  writeFileSync(
    join(place().directory, 'studio.json'),
    JSON.stringify({
      ...entry,
      command: ['/usr/bin/studio'],
      socket: '/run/studio.sock',
    }),
  );
  expect(unregisterProgram(place(), PROGRAM)).toEqual({ status: 'of-another' });
  expect(unregisterProgram(place(), '/usr/bin/studio')).toEqual({ status: 'removed' });
});
