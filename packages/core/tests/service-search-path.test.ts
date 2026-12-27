import { expect, test } from 'bun:test';
import { serviceSearchPath } from '../src/entrypoints/process';

const SYSTEM = '/usr/local/sbin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin';

test('the PATH of a service has the folders of the system, and of Homebrew on a Mac', () => {
  expect(serviceSearchPath({ platform: 'linux' })).toBe(SYSTEM);
  expect(serviceSearchPath({ platform: 'darwin' })).toBe(
    `/opt/homebrew/bin:/opt/homebrew/sbin:${SYSTEM}`,
  );
  expect(serviceSearchPath()).toBe(serviceSearchPath({ platform: process.platform }));
});

test('it finds what the person installed only when it is given the home folder', () => {
  const homeDirectory = '/home/example-user';
  expect(serviceSearchPath({ platform: 'linux', homeDirectory })).toBe(
    `/home/example-user/.local/bin:/home/example-user/.bun/bin:${SYSTEM}`,
  );
});

test('the folders of the product come first, and none is there twice', () => {
  const first = ['/opt/tool/bin', '/usr/bin', '/opt/tool/bin'];
  expect(serviceSearchPath({ platform: 'linux', first })).toBe(
    '/opt/tool/bin:/usr/bin:/usr/local/sbin:/usr/local/bin:/bin:/usr/sbin:/sbin',
  );
});

test.each(['bin', '', '/a:/b', '/a\n'])(
  'a folder that is none is refused: %p',
  (folder) => {
    expect(() => serviceSearchPath({ first: [folder] })).toThrow('absolute');
  },
);
