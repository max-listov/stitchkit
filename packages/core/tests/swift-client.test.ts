/**
 * The generated Swift client, compiled and run against a real server.
 *
 * Needs `swiftc`. Where there is none, name an image that has it:
 * `STITCHKIT_SWIFT_IMAGE=swift:6.4 bun test tests/swift-client.test.ts`.
 */
import { describe, expect, test } from 'bun:test';
import { copyFile, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateSwiftSDK, type SwiftSDKOptions } from '../src/entrypoints/server';
import { selection } from './fixtures/swift-sdk/example';
import { serveJoinedFrames } from './fixtures/swift-sdk/joined';
import { relayClient, serveRelay } from './fixtures/swift-sdk/relay';
import { serveSwiftChecks } from './fixtures/swift-sdk/server';
import { reapAfterEachTest, trackProcess } from './support/process-reaper';

reapAfterEachTest();

const FIXTURES = join(import.meta.dir, 'fixtures/swift-sdk');
const image = Bun.which('swiftc') ? undefined : process.env.STITCHKIT_SWIFT_IMAGE;
const available = Boolean(Bun.which('swiftc') ?? image);

async function run(
  directory: string,
  command: readonly string[],
  stdin?: ReadableStream<Uint8Array>,
) {
  // The compiler sometimes leaves its own working files, so they get a directory that goes with them.
  const scratch = await mkdtemp(join(tmpdir(), 'swift-run-'));
  try {
    return await spawned(directory, command, scratch, stdin);
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

async function spawned(
  directory: string,
  command: readonly string[],
  scratch: string,
  stdin?: ReadableStream<Uint8Array>,
) {
  const docker = ['docker', 'run', '--rm', '-i', '--init', '--network', 'host'];
  const child = Bun.spawn(
    image
      ? [...docker, '-v', `${directory}:${directory}`, '-w', directory, image, ...command]
      : [...command],
    {
      cwd: directory,
      env: { ...process.env, TMPDIR: scratch },
      stdin: stdin ?? 'ignore',
      stdout: 'pipe',
      stderr: 'pipe',
    },
  );
  trackProcess(child.pid);
  const [out, err, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  if (code !== 0) throw new Error(`${command[0]} exited with ${code}\n${out}\n${err}`);
  return out;
}

/** The generated files and a program beside them, compiled as one module. */
async function compiled(
  programs: string | readonly string[],
  body: (directory: string) => Promise<void>,
  mode: readonly string[] = [],
  client: SwiftSDKOptions = selection,
) {
  const own = [programs].flat().map((program) => `${program}.swift`);
  // A socket path has room for about a hundred bytes, so the directory name is short.
  const directory = await mkdtemp(join(tmpdir(), 'swift-'));
  try {
    const files = Object.entries(generateSwiftSDK(client));
    for (const [name, source] of files) await Bun.write(join(directory, name), source);
    for (const name of own) await copyFile(join(FIXTURES, name), join(directory, name));
    const options = [
      '-swift-version',
      '6',
      '-warnings-as-errors',
      '-parse-as-library',
      ...mode,
    ];
    const sources = [...files.map(([name]) => name), ...own];
    await run(directory, ['swiftc', ...options, ...sources, '-o', 'program']);
    await body(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

/** What a new application project turns on: its own code is on the main actor unless it says otherwise. */
const MAIN_ACTOR = [
  '-default-isolation',
  'MainActor',
  '-enable-upcoming-feature',
  'NonisolatedNonsendingByDefault',
];

/** Swift 6.1 compiles the client; that default came with 6.2, so an older compiler has nothing to try. */
async function knowsDefaultIsolation(): Promise<boolean> {
  const answer = await run(tmpdir(), ['swiftc', '--version']);
  const [, major, minor] = /Swift version (\d+)\.(\d+)/.exec(answer) ?? [];
  if (major === undefined) throw new Error(`swiftc names no version: ${answer}`);
  return Number(major) > 6 || (Number(major) === 6 && Number(minor) >= 2);
}
const isolates = available && (await knowsDefaultIsolation());

describe.skipIf(!available)('generated Swift client', () => {
  test('builds requests and keeps absent, null and unknown values apart', async () => {
    await compiled('Check', async (directory) => {
      expect(await run(directory, ['./program'])).toContain('passed');
    });
  }, 180_000);

  test.skipIf(!isolates)(
    'compiles into a module that is on the main actor by default',
    async () => {
      await compiled(
        'Isolated',
        async (directory) => {
          expect(await run(directory, ['./program'])).toContain('off the main actor');
        },
        MAIN_ACTOR,
      );
    },
    180_000,
  );

  test('carries values, refusals, timeouts and streams over URLSession and a Unix socket', async () => {
    await compiled('Live', async (directory) => {
      const server = serveSwiftChecks(join(directory, 's'));
      try {
        const out = await run(directory, ['./program', server.url, join(directory, 's')]);
        expect(out.trim().split('\n')).toEqual([
          'URLSession: values, refusals and streams passed',
          'Unix socket: values, refusals and streams passed',
          'Connections passed',
        ]);
      } finally {
        await server.stop();
      }
    });
  }, 180_000);

  test('does the same over URLSession, a Unix socket and calls of a named service', async () => {
    await compiled(
      ['Relay', 'ServiceConnection', 'Relayed'],
      async (directory) => {
        const server = serveRelay(join(directory, 's'));
        try {
          const out = await run(directory, [
            './program',
            server.url,
            join(directory, 's'),
          ]);
          expect(out.trim().split('\n')).toEqual([
            'URLSession passed',
            'Unix socket passed',
            'Service calls passed',
            'Errors passed',
          ]);
        } finally {
          await server.stop();
        }
      },
      [],
      relayClient,
    );
  }, 180_000);

  test('a stream over a Unix socket gives back the memory of what was read', async () => {
    await compiled('Memory', async (directory) => {
      const [apart, joined] = [join(directory, 's'), join(directory, 'j')];
      const server = serveSwiftChecks(apart);
      const frames = serveJoinedFrames(joined);
      try {
        // 100 MB each: frames that empty the buffer, and frames that come with the start of the next.
        const grown = await Promise.all(
          [apart, joined].map(async (path) =>
            Number(await run(directory, ['./program', path])),
          ),
        );
        const limit = 5 * 1024 * 1024;
        expect(grown.map((bytes) => (bytes < limit ? 'kept' : bytes))).toEqual([
          'kept',
          'kept',
        ]);
      } finally {
        frames.stop();
        await server.stop();
      }
    });
  }, 180_000);

  test('snapshot watches report how each socket ended and leave none open', async () => {
    await compiled('Watch', async (directory) => {
      const peer = Bun.spawn(['bun', join(FIXTURES, 'loopback.ts')], {
        stdout: 'pipe',
        stderr: 'ignore',
      });
      trackProcess(peer.pid);
      expect(await run(directory, ['./program'], peer.stdout)).toContain(
        'scenarios passed',
      );
      expect(await peer.exited).toBe(0);
    });
  }, 180_000);
});
