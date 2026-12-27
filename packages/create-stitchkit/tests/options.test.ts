import { describe, expect, test } from 'bun:test';
import { parseOptions } from '../src/options';

describe('create-stitchkit options', () => {
  test('parses a destination and install preference', () => {
    expect(parseOptions(['my-app'])).toEqual({
      destination: 'my-app',
      install: true,
      template: 'application',
      devkit: false,
      parts: [],
    });
    expect(parseOptions(['my-app', '--no-install'])).toEqual({
      destination: 'my-app',
      install: false,
      template: 'application',
      devkit: false,
      parts: [],
    });
  });

  test('parses the isolated repository example', () => {
    expect(parseOptions(['my-app', '--example', 'repository'])).toEqual({
      destination: 'my-app',
      install: true,
      template: 'application',
      devkit: false,
      parts: [],
      example: 'repository',
      database: 'postgres',
    });
  });

  test('takes the database, and leaves an absent one to the question', () => {
    expect(parseOptions(['my-app', '--database', 'none'])).toMatchObject({
      database: 'none',
    });
    expect(parseOptions(['my-app'])).not.toHaveProperty('database');
    expect(() => parseOptions(['my-app', '--database', 'mysql'])).toThrow(
      'none, sqlite, postgres',
    );
    expect(() => parseOptions(['my-app', '--database'])).toThrow(
      '--database requires a value (one of: none, sqlite, postgres)',
    );
    expect(() =>
      parseOptions(['my-bot', '--template', 'telegram-bot', '--database', 'sqlite']),
    ).toThrow('--database is only supported by the application template');
  });

  test('an example brings its own database and refuses another', () => {
    expect(parseOptions(['my-app', '--example', 'showcase'])).toMatchObject({
      database: 'sqlite',
    });
    expect(() =>
      parseOptions(['my-app', '--example', 'showcase', '--database', 'postgres']),
    ).toThrow('The showcase example is written for sqlite');
  });

  test('parses a custom display name', () => {
    expect(parseOptions(['talk-control', '--display-name', 'Talk Control'])).toEqual({
      destination: 'talk-control',
      install: true,
      template: 'application',
      devkit: false,
      parts: [],
      displayName: 'Talk Control',
    });
  });

  test('parses the agent template and rejects application-only overlays', () => {
    expect(parseOptions(['my-agent', '--template', 'agent'])).toEqual({
      destination: 'my-agent',
      install: true,
      template: 'agent',
      devkit: false,
      parts: [],
    });
    expect(() =>
      parseOptions(['my-agent', '--template', 'agent', '--example', 'repository']),
    ).toThrow('--example is only supported');
    expect(() => parseOptions(['my-agent', '--template', 'unknown'])).toThrow(
      'Unknown template',
    );
  });

  test('parses the Telegram bot template, which takes no example either', () => {
    expect(parseOptions(['my-bot', '--template', 'telegram-bot'])).toEqual({
      destination: 'my-bot',
      install: true,
      template: 'telegram-bot',
      devkit: false,
      parts: [],
    });
    expect(() =>
      parseOptions(['my-bot', '--template', 'telegram-bot', '--example', 'repository']),
    ).toThrow('--example is only supported');
  });

  test('rejects missing and extra destinations', () => {
    expect(() => parseOptions([])).toThrow('Exactly one destination');
    expect(() => parseOptions(['one', 'two'])).toThrow('Exactly one destination');
  });

  test('rejects unknown options', () => {
    expect(() => parseOptions(['app', '--package-manager=npm'])).toThrow(
      'Unknown option',
    );
  });

  test('rejects missing and unknown examples', () => {
    expect(() => parseOptions(['app', '--example'])).toThrow(
      '--example requires a value',
    );
    expect(() => parseOptions(['app', '--example', 'notes'])).toThrow('Unknown example');
  });

  test('rejects a missing display name', () => {
    expect(() => parseOptions(['app', '--display-name'])).toThrow(
      '--display-name requires a value',
    );
  });

  test('adds StitchDevKit only when asked, and never without the dependencies', () => {
    expect(parseOptions(['my-app', '--devkit'])).toMatchObject({ devkit: true });
    expect(() => parseOptions(['my-app', '--devkit', '--no-install'])).toThrow(
      'create-stitchkit devkit add',
    );
  });

  test('changes a project that exists, here or in a named directory', () => {
    expect(parseOptions(['devkit', 'add'])).toEqual({ devkit: 'add', project: '.' });
    expect(parseOptions(['devkit', 'remove', 'my-app'])).toEqual({
      devkit: 'remove',
      project: 'my-app',
    });
    expect(() => parseOptions(['devkit', 'update'])).toThrow('<add|remove>');
    // A project may still be called `devkit`.
    expect(parseOptions(['devkit'])).toMatchObject({ destination: 'devkit' });
  });

  test('takes parts with a new project and for one that exists', () => {
    expect(parseOptions(['my-app', '--with', 'owner, inquiries'])).toMatchObject({
      destination: 'my-app',
      parts: ['owner', 'inquiries'],
    });
    expect(parseOptions(['add', 'inquiries', 'my-app'])).toEqual({
      add: 'inquiries',
      project: 'my-app',
    });
    expect(parseOptions(['add', 'owner'])).toEqual({ add: 'owner', project: '.' });
    // `add` alone is a name like any other.
    expect(parseOptions(['add'])).toMatchObject({ destination: 'add' });
  });

  test('refuses parts where they have no place', () => {
    expect(() => parseOptions(['my-app', '--with'])).toThrow('--with requires a value');
    expect(() => parseOptions(['my-app', '--with', 'shop'])).toThrow('owner, inquiries');
    expect(() => parseOptions(['add', 'shop'])).toThrow('owner, inquiries');
    expect(() =>
      parseOptions(['my-app', '--database', 'none', '--with', 'inquiries']),
    ).toThrow('choose --database sqlite or postgres');
    expect(() =>
      parseOptions(['my-app', '--example', 'showcase', '--with', 'owner']),
    ).toThrow('An example is complete as it is');
    expect(() =>
      parseOptions(['my-agent', '--template', 'agent', '--with', 'owner']),
    ).toThrow('--with is only supported by the application and the site templates');
    expect(() =>
      parseOptions(['my-site', '--template', 'site', '--with', 'owner']),
    ).toThrow('The site template has no owner part');
    expect(
      parseOptions(['my-site', '--template', 'site', '--with', 'inquiries']),
    ).toMatchObject({ template: 'site', parts: ['inquiries'] });
  });
});
