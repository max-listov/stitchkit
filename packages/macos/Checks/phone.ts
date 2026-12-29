/** Builds the check for the iPhone, and runs it in a simulator of its own. */
import { copyFile, mkdir, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { iosAppSources } from '../src/index';
import { checkMarks } from './marks';

const BUNDLE = 'dev.stitchkit.phone-check';
const FIXTURES = join(import.meta.dir, '../../core/tests/fixtures/swift-sdk');
const Runtimes = z.object({
  runtimes: z.array(
    z.object({
      identifier: z.string(),
      platform: z.string(),
      isAvailable: z.boolean(),
      supportedDeviceTypes: z.array(
        z.object({ identifier: z.string(), productFamily: z.string() }),
      ),
    }),
  ),
});

export async function run(command: readonly string[]): Promise<string> {
  const child = Bun.spawn([...command], {
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const [out, err, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  if (code !== 0)
    throw new Error(
      `${command.slice(0, 4).join(' ')} exited with ${code}\n${out}\n${err}`,
    );
  return out.trim();
}

const simctl = (...command: string[]) => run(['/usr/bin/xcrun', 'simctl', ...command]);

/** The kit for the simulator, or `undefined` where only the Command Line Tools are. */
export function simulatorKit(): string | undefined {
  if (process.platform !== 'darwin') return undefined;
  const asked = Bun.spawnSync(
    ['/usr/bin/xcrun', '--sdk', 'iphonesimulator', '--show-sdk-path'],
    { stderr: 'ignore' },
  );
  return asked.exitCode === 0 ? asked.stdout.toString().trim() : undefined;
}

/** The service the check talks to. It is a program of the core, whose types are its own. */
export async function startRelay(directory: string) {
  const child = Bun.spawn(['bun', join(FIXTURES, 'relay.ts'), directory], {
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'inherit',
  });
  for await (const chunk of child.stdout) {
    const url = new TextDecoder().decode(chunk).trim();
    return {
      url,
      async stop() {
        child.kill();
        await child.exited;
      },
    };
  }
  throw new Error(`The service of the check ended with ${await child.exited}`);
}

/** `Phone.app` in `directory`, where `startRelay` has written the client. */
export async function buildPhoneCheck(directory: string, kit: string): Promise<string> {
  const app = join(directory, 'Phone.app');
  await mkdir(app);
  await Bun.write(join(directory, 'CheckMarks.swift'), checkMarks);
  for (const name of ['Relay.swift', 'ServiceConnection.swift'])
    await copyFile(join(FIXTURES, name), join(directory, name));
  await copyFile(
    join(import.meta.dir, 'PhoneCheck.swift'),
    join(directory, 'PhoneCheck.swift'),
  );
  const own = (await readdir(directory)).filter((name) => name.endsWith('.swift'));
  const chip = process.arch === 'arm64' ? 'arm64' : 'x86_64';
  await run([
    '/usr/bin/xcrun',
    '--sdk',
    'iphonesimulator',
    'swiftc',
    '-sdk',
    kit,
    '-target',
    `${chip}-apple-ios17.0-simulator`,
    '-swift-version',
    '6',
    '-warnings-as-errors',
    '-parse-as-library',
    ...iosAppSources(),
    ...own.map((name) => join(directory, name)),
    '-o',
    join(app, 'Phone'),
  ]);
  const info = {
    CFBundleIdentifier: BUNDLE,
    CFBundleExecutable: 'Phone',
    CFBundleName: 'Phone',
    CFBundlePackageType: 'APPL',
    CFBundleShortVersionString: '1.0',
    CFBundleVersion: '1',
    MinimumOSVersion: '17.0',
    UILaunchScreen: {},
    // The server of the check has no certificate.
    NSAppTransportSecurity: { NSAllowsLocalNetworking: true },
  };
  const plist = join(app, 'Info.plist');
  await Bun.write(plist, JSON.stringify(info));
  await run(['/usr/bin/plutil', '-convert', 'xml1', plist]);
  await run(['/usr/bin/codesign', '--force', '--sign', '-', app]);
  return app;
}

/** A simulator nobody else uses, gone afterwards. The newest iPhone of the newest system. */
async function withPhone<T>(use: (phone: string) => Promise<T>): Promise<T> {
  const { runtimes } = Runtimes.parse(
    JSON.parse(await simctl('list', 'runtimes', 'available', '--json')),
  );
  const system = runtimes
    .filter(({ platform, isAvailable }) => platform === 'iOS' && isAvailable)
    .at(-1);
  const kind = system?.supportedDeviceTypes
    .filter(({ productFamily }) => productFamily === 'iPhone')
    .at(-1);
  if (!system || !kind) throw new Error('Xcode has no simulator of an iPhone installed');
  const phone = await simctl(
    'create',
    'stitchkit check',
    kind.identifier,
    system.identifier,
  );
  try {
    await simctl('bootstatus', phone, '-b');
    return await use(phone);
  } finally {
    await simctl('shutdown', phone).catch(() => undefined);
    await simctl('delete', phone);
  }
}

/** A simulator that has just been made starts its first app slowly; what the app does is quick. */
const LIMITS = { startMs: 240_000, workMs: 90_000 };

/** What the app said until it passed. A refusal names what ran out, or how the app ended. */
export async function followPhone(
  command: readonly string[],
  limits: { readonly startMs: number; readonly workMs: number },
  onPassed: () => Promise<void>,
): Promise<string[]> {
  const child = Bun.spawn([...command], {
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
  });
  let late: string | undefined;
  const limit = (ms: number, what: string) =>
    setTimeout(() => {
      late = `${what} for ${ms / 1000} s`;
      child.kill();
    }, ms);
  let timer = limit(limits.startMs, 'it said nothing');
  const errors = new Response(child.stderr).text();
  const decoder = new TextDecoder();
  let text = '';
  for await (const chunk of child.stdout) {
    const hadStarted = text.includes('phone: ');
    text += decoder.decode(chunk, { stream: true });
    if (!hadStarted && text.includes('phone: ')) {
      clearTimeout(timer);
      timer = limit(limits.workMs, 'it did not finish');
    }
    if (!text.includes('phone: passed')) continue;
    await onPassed();
    break;
  }
  clearTimeout(timer);
  child.kill();
  const code = await child.exited;
  const said = [...text.matchAll(/^phone: (.+?)\r?$/gm)].map((match) => match[1] ?? '');
  if (said.at(-1) !== 'passed')
    throw new Error(
      `The app on the iPhone stopped: ${late ?? `it ended with ${code}`}\n${text}\n${await errors}`,
    );
  return said;
}

/** What the app said, line by line. `picture` keeps what it showed at the end. */
export async function runPhoneCheck(
  app: string,
  url: string,
  socket: string,
  picture?: string,
): Promise<string[]> {
  return await withPhone(async (phone) => {
    await simctl('install', phone, app);
    return await followPhone(
      [
        ...['/usr/bin/xcrun', 'simctl', 'launch', '--console-pty', phone, BUNDLE],
        ...[url, socket],
      ],
      LIMITS,
      async () => {
        if (picture) await simctl('io', phone, 'screenshot', picture);
        await simctl('terminate', phone, BUNDLE);
      },
    );
  });
}
