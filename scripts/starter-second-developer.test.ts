import { expect, test } from 'bun:test';
import { isSameEnvironment } from './starter-second-developer';

const environment = (web: number, api: number, name = 'shop') =>
  `APP_NAME=${name}\nAPI_PORT=${api}\nWEB_PORT=${web}\nBIND_HOST=127.0.0.1\n`;

test('two environments are the same when only the free ports differ', () => {
  expect(isSameEnvironment(environment(3210, 3211), environment(3212, 3213))).toBe(true);
});

test('any other difference is a difference', () => {
  const first = environment(3210, 3211);
  expect(isSameEnvironment(first, environment(3210, 3211, 'other'))).toBe(false);
  expect(isSameEnvironment(first, `${environment(3212, 3213)}EXTRA=1\n`)).toBe(false);
  expect(isSameEnvironment(first, first.replace('WEB_PORT=3210\n', ''))).toBe(false);
  expect(isSameEnvironment('A=1\n', 'A=2\n')).toBe(false);
});
