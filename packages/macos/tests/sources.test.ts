import { describe, expect, test } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import { basename } from 'node:path';
import { defineContract } from 'stitchkit/contract';
import { liveFeedStream } from 'stitchkit/live';
import { generateSwiftSDK } from 'stitchkit/server';
import { z } from 'zod';
import {
  iosAppSources,
  macosAppSources,
  macosCheckSources,
  macosInstalledLiveSources,
  macosLiveSources,
} from '../src/index';

const files = macosAppSources();
const TYPE =
  /^(?:@\w+(?:\([^)]*\))?\s+)*(?:nonisolated |public |final |private )*(?:class|struct|enum|actor|protocol) (\w+)/gm;
const typesOf = (source: string) =>
  [...source.matchAll(TYPE)].map((match) => match[1] ?? '');

describe('macosAppSources', () => {
  test('names every Swift file by its absolute path', () => {
    expect(files.map((path) => basename(path))).toEqual([
      'StitchAccess.swift',
      'StitchAccessGuide.swift',
      'StitchApp.swift',
      'StitchArrival.swift',
      'StitchFeed.swift',
      'StitchHand.swift',
      'StitchHints.swift',
      'StitchHover.swift',
      'StitchLoginItem.swift',
      'StitchLook.swift',
      'StitchMarks.swift',
      'StitchMenu.swift',
      'StitchMenuBarItem.swift',
      'StitchMenuPanel.swift',
      'StitchNotifications.swift',
      'StitchOwnerAsks.swift',
      'StitchOwnerChallenge.swift',
      'StitchPhoneInvitation.swift',
      'StitchPhoneKey.swift',
      'StitchPhones.swift',
      'StitchPlacement.swift',
      'StitchPopover.swift',
      'StitchProgram.swift',
      'StitchReading.swift',
      'StitchRecords.swift',
      'StitchService.swift',
      'StitchShow.swift',
      'StitchSplit.swift',
      'StitchState.swift',
      'StitchSystemLook.swift',
      'StitchTable.swift',
      'StitchToolbar.swift',
      'StitchWatch.swift',
      'StitchWindow.swift',
      'StitchWork.swift',
    ]);
    for (const path of files) expect(existsSync(path)).toBe(true);
  });

  test('gives an iPhone the files that need nothing of the Mac', () => {
    const shared = iosAppSources();
    expect(shared.map((path) => basename(path))).toEqual([
      'StitchFeed.swift',
      'StitchLook.swift',
      'StitchMarks.swift',
      'StitchOwnerChallenge.swift',
      'StitchPhoneInvitation.swift',
      'StitchPhoneKey.swift',
      'StitchRecords.swift',
      'StitchState.swift',
      'StitchWatch.swift',
      'StitchWork.swift',
    ]);
    for (const path of shared) expect(files).toContain(path);
  });

  test('keeps the part of a live build apart from what a released app gets', () => {
    expect(macosLiveSources().map((path) => basename(path))).toEqual([
      'StitchLiveReload.swift',
    ]);
    const { host, app } = macosInstalledLiveSources();
    expect([...host, ...app].map((path) => basename(path))).toEqual([
      'StitchLiveHost.swift',
      'StitchLiveApp.swift',
    ]);
    expect(macosCheckSources().map((path) => basename(path))).toEqual([
      'StitchChecks.swift',
    ]);
    for (const path of files)
      expect(readFileSync(path, 'utf8')).not.toMatch(
        /StitchLive|STITCH_LIVE|StitchCheck/,
      );
  });

  test('its types stand beside those of a generated client in one module', () => {
    const State = z.object({ on: z.boolean() });
    const home = defineContract(
      { prefix: 'home' },
      {
        state: { method: 'GET', path: '/state', desc: 'State', output: State },
        watch: {
          method: 'GET',
          path: '/watch',
          desc: 'Watch',
          stream: liveFeedStream({ state: State, change: State }),
        },
      },
    );
    const client = Object.entries(
      generateSwiftSDK({
        services: { home: { contract: home } },
        unixSocket: true,
        ownerCheck: true,
      }),
    );
    const taken = new Set(client.flatMap(([, source]) => typesOf(source)));
    expect(taken.size).toBeGreaterThan(5);
    const { host, app } = macosInstalledLiveSources();
    const own = [
      ...files,
      ...macosLiveSources(),
      ...macosCheckSources(),
      ...host,
      ...app,
    ].flatMap((path) => typesOf(readFileSync(path, 'utf8')));
    expect(own).toContain('StitchMenuBarItem');
    expect(own.filter((name) => taken.has(name))).toEqual([]);
    // A type of the app's own cannot meet one of these either.
    expect(own.filter((name) => !name.startsWith('Stitch'))).toEqual([]);
    const names = new Set(client.map(([name]) => name));
    expect(files.filter((path) => names.has(basename(path)))).toEqual([]);
  });

  test('needs no Xcode: every attribute works with the Command Line Tools alone', () => {
    // `@State` is a macro since the macOS 27 SDK, and its plugin comes only with Xcode. A new name
    // belongs here once a Mac without Xcode has compiled it: CI does on macOS 27.
    const known = new Set(
      `@main @MainActor @Observable @ObservationIgnored @Environment @ViewBuilder @StitchState
       @available @autoclosure @convention @discardableResult @escaping @objc @unchecked @unknown
       #available #selector #if #else #endif #fileID #line`.split(/\s+/),
    );
    const { host, app } = macosInstalledLiveSources();
    const used = [
      ...files,
      ...macosLiveSources(),
      ...macosCheckSources(),
      ...host,
      ...app,
    ].flatMap((path) => {
      const code = readFileSync(path, 'utf8').replace(/^\s*\/\/.*$/gm, '');
      return code.match(/(?<![\w"])[@#][A-Za-z]\w*/g) ?? [];
    });
    expect([...new Set(used)].filter((name) => !known.has(name))).toEqual([]);
    expect(used).toContain('@StitchState');
  });

  test('has no look of its own: what the system has a look for stands in two files', () => {
    const system = ['StitchSystemLook.swift', 'StitchLook.swift'];
    for (const path of files) {
      if (system.includes(basename(path))) continue;
      const code = readFileSync(path, 'utf8').replace(/^\s*\/\/.*$/gm, '');
      expect(
        code.match(
          /cornerRadius|\bfont\b|NSVisualEffectView|Material|Color\(|\.opacity/g,
        ),
      ).toBeNull();
    }
    // And a colour that both systems share is one of theirs, not a mixed one.
    const look = readFileSync(
      files.find((path) => path.endsWith('/StitchLook.swift')) ?? '',
      'utf8',
    );
    const colours = look.match(/\bColor\([^)]*\)/g) ?? [];
    expect(colours).toHaveLength(8);
    for (const colour of colours)
      expect(colour).toMatch(/^Color\((ns|ui)Color: \.\w+\)$/);
  });
});
