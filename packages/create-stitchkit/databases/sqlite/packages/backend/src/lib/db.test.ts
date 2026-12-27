import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { defineSqliteMigrations } from 'stitchkit/application';
import { openDatabase } from './db';

const first = {
  version: 1,
  name: 'people',
  statements: ['CREATE TABLE people (name TEXT NOT NULL)'],
};
const second = {
  version: 2,
  name: 'people-city',
  statements: ["ALTER TABLE people ADD COLUMN city TEXT NOT NULL DEFAULT ''"],
};

let directory: string;
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'app-database-'));
});
afterEach(() => rmSync(directory, { recursive: true, force: true }));

function withOnePerson(): string {
  const path = join(directory, 'nested', 'app.sqlite');
  const database = openDatabase(path, defineSqliteMigrations([first]));
  database.run("INSERT INTO people VALUES ('Ada')");
  database.close();
  return path;
}

test('a new table is made in a file only its owner reads', () => {
  const path = withOnePerson();
  expect(statSync(path).mode & 0o777).toBe(0o600);
});

test('a migration keeps what the table holds', () => {
  const database = openDatabase(withOnePerson(), defineSqliteMigrations([first, second]));
  expect(database.query('SELECT * FROM people').all()).toEqual([
    { name: 'Ada', city: '' },
  ]);
  database.close();
});

test('a migration that fails halfway leaves nothing behind', () => {
  const path = withOnePerson();
  const broken = {
    ...second,
    statements: [...second.statements, 'INSERT INTO missing VALUES (1)'],
  };
  expect(() => openDatabase(path, defineSqliteMigrations([first, broken]))).toThrow();

  // The same version, corrected, runs on the database as it was before.
  const database = openDatabase(path, defineSqliteMigrations([first, second]));
  expect(database.query('SELECT * FROM people').all()).toEqual([
    { name: 'Ada', city: '' },
  ]);
  database.close();
});

test('a migration that has run and was edited is refused', () => {
  const path = withOnePerson();
  const edited = { ...first, statements: ['CREATE TABLE people (name TEXT)'] };
  expect(() => openDatabase(path, defineSqliteMigrations([edited]))).toThrow();
});
