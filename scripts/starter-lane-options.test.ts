import { describe, expect, test } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseStarterLaneOptions } from './starter-lane-options';

describe('starter lane options', () => {
  test('parses explicit mode, variant and browser combinations', () => {
    expect(
      parseStarterLaneOptions([
        '--mode=target',
        '--variant=sqlite',
        '--browser=chromium',
      ]),
    ).toEqual({
      mode: 'target',
      variant: 'sqlite',
      browser: 'chromium',
    });
    expect(
      parseStarterLaneOptions(['--browser=all', '--variant=repository', '--mode=head']),
    ).toEqual({
      mode: 'head',
      variant: 'repository',
      browser: 'all',
    });
  });

  test('fails first on missing, duplicate, empty and unknown arguments', () => {
    expect(() => parseStarterLaneOptions(['--mode=target', '--browser=all'])).toThrow(
      'Expected exactly one --variant=<value> argument',
    );
    expect(() =>
      parseStarterLaneOptions([
        '--mode=target',
        '--mode=head',
        '--variant=sqlite',
        '--browser=all',
      ]),
    ).toThrow('Expected exactly one --mode=<value> argument');
    expect(() =>
      parseStarterLaneOptions(['--mode=', '--variant=sqlite', '--browser=all']),
    ).toThrow('--mode=<value> cannot be empty');
    expect(() =>
      parseStarterLaneOptions(['--mode=other', '--variant=sqlite', '--browser=all']),
    ).toThrow('Unknown starter lane mode: other');
    expect(() =>
      parseStarterLaneOptions(['--mode=head', '--variant=other', '--browser=all']),
    ).toThrow('Unknown starter lane variant: other');
    expect(() =>
      parseStarterLaneOptions(['--mode=head', '--variant=sqlite', '--browser=other']),
    ).toThrow('Unknown starter lane browser: other');
    expect(() =>
      parseStarterLaneOptions([
        '--mode=head',
        '--variant=sqlite',
        '--browser=all',
        '--head',
      ]),
    ).toThrow('Unknown starter lane arguments: --head');
  });

  test('keeps an absolute evidence directory and refuses a relative or repeated one', () => {
    expect(
      parseStarterLaneOptions([
        '--mode=target',
        '--variant=repository',
        '--browser=webkit',
        '--evidence-dir=/tmp/starter-evidence',
      ]),
    ).toEqual({
      mode: 'target',
      variant: 'repository',
      browser: 'webkit',
      evidenceDir: '/tmp/starter-evidence',
    });
    expect(() =>
      parseStarterLaneOptions([
        '--mode=head',
        '--variant=sqlite',
        '--browser=all',
        '--evidence-dir=evidence',
      ]),
    ).toThrow('--evidence-dir must be an absolute path: evidence');
    expect(() =>
      parseStarterLaneOptions([
        '--mode=head',
        '--variant=sqlite',
        '--browser=all',
        '--evidence-dir=/a',
        '--evidence-dir=/b',
      ]),
    ).toThrow('Expected exactly one --evidence-dir=<value> argument');
  });

  test('head sqlite lane wires the real-browser HTTP/1.1 retry smoke', () => {
    expect(librarySmokes()).toContain('browser-http-retry-smoke.ts');
  });

  test('head sqlite lane wires the two-page client update smoke', () => {
    expect(librarySmokes()).toContain('browser-client-update-smoke.ts');
  });
});

/** The scripts the head sqlite lane runs in a real browser, each one present on disk. */
function librarySmokes(): string[] {
  const lane = readFileSync(join(import.meta.dir, 'starter-lane.ts'), 'utf8');
  const helper = readFileSync(join(import.meta.dir, 'starter-browser-smoke.ts'), 'utf8');
  expect(lane).toMatch(
    /if\s*\(\s*mode === 'head'\s*&&\s*variant === 'sqlite'\s*\)\s*\{\s*await runLibraryBrowserSmokes\(/,
  );
  return [...helper.matchAll(/'(browser-[a-z-]+\.ts)'/g)]
    .map(([, name = '']) => name)
    .filter((name) =>
      existsSync(join(import.meta.dir, '../packages/core/scripts', name)),
    );
}
