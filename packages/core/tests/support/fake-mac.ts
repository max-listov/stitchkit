/**
 * The commands of a Mac that building, installing and running an app needs, on any system: a
 * signature is a file inside the bundle, a compiled program is its sources, launchd is a table.
 * What only a real Mac can say — that Apple's tools accept the result — is not claimed here.
 */
import { createHash } from 'node:crypto';
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join } from 'node:path';
import type { LaunchdHostAdapter } from '../../src/entrypoints/service-host';
import type { MacosCommandRunner } from '../../src/entrypoints/service-host/macos';
import { canonicalHostPath } from '../../src/service-host/host-adapter';

export const TEAM = 'A1B2C3D4E5';
const IDENTITY = (team: string) => `Developer ID Application: Example (${team})`;

interface Signature {
  identifier: string;
  team: string;
  runtime: boolean;
}

const plistValue = (plist: string, key: string) =>
  new RegExp(`<key>${key}</key>\\s*<string>([^<]*)</string>`).exec(plist)?.[1];

export function fakeMac(options: { team?: string } = {}) {
  const calls: string[][] = [];
  const table = new Map<
    number,
    { command: string; signature?: Signature; type?: string; parent?: number }
  >();
  /** Bundle identifiers by the path LaunchServices knows them at. */
  const registered = new Map<string, string>();
  const team = options.team ?? TEAM;
  /** The app the person works in. */
  const front: { pid: number | null } = { pid: null };
  const answer = (stdout = '', stderr = '', exitCode = 0) => ({
    stdout,
    stderr,
    exitCode,
  });

  const signatureOf = (
    target: string,
  ): { signature: Signature; content: string } | undefined => {
    if (/^\d+$/.test(target)) {
      const signature = table.get(Number(target))?.signature;
      return signature && { signature, content: target };
    }
    const file = statSync(target).isDirectory()
      ? join(target, 'Contents', '_CodeSignature')
      : `${target}.signature`;
    if (!existsSync(file)) return undefined;
    const program = statSync(target).isDirectory()
      ? readFileSync(join(target, 'Contents', 'Info.plist'), 'utf8') +
        readFileSync(mainProgram(target), 'utf8')
      : readFileSync(target, 'utf8');
    return { signature: JSON.parse(readFileSync(file, 'utf8')), content: program };
  };
  const mainProgram = (app: string) =>
    join(
      app,
      'Contents',
      'MacOS',
      plistValue(
        readFileSync(join(app, 'Contents', 'Info.plist'), 'utf8'),
        'CFBundleExecutable',
      ) ?? '',
    );

  function codesign(args: readonly string[]) {
    const target = args.at(-1) ?? '';
    if (args.includes('--sign')) {
      const signature: Signature = {
        identifier: target.endsWith('.app')
          ? (plistValue(
              readFileSync(join(target, 'Contents', 'Info.plist'), 'utf8'),
              'CFBundleIdentifier',
            ) ?? '')
          : basename(target),
        team,
        runtime: args.includes('runtime'),
      };
      writeFileSync(
        target.endsWith('.app')
          ? join(target, 'Contents', '_CodeSignature')
          : `${target}.signature`,
        JSON.stringify(signature),
      );
      return answer();
    }
    const found = signatureOf(target);
    if (!found) return answer('', `${target}: code object is not signed at all`, 1);
    const { signature, content } = found;
    if (args[0] === '--verify' && args.length === 2) return answer();
    if (args.includes('--verify')) {
      const requirement = args.find((arg) => arg.startsWith('-R=')) ?? '';
      const holds =
        requirement.includes(`= "${signature.team}"`) &&
        (!requirement.includes('identifier "') ||
          requirement.includes(`identifier "${signature.identifier}"`));
      return holds
        ? answer()
        : answer('', 'does not satisfy its designated Requirement', 3);
    }
    if (args.includes('--entitlements')) return answer();
    return answer(
      '',
      [
        `Identifier=${signature.identifier}`,
        `CodeDirectory v=20500 flags=${signature.runtime ? '0x10000(runtime)' : '0x0(none)'}`,
        `CDHash=${createHash('sha1').update(content).digest('hex')}`,
        `Authority=${IDENTITY(signature.team)}`,
        'Authority=Developer ID Certification Authority',
        'Authority=Apple Root CA',
        `TeamIdentifier=${signature.team}`,
      ].join('\n'),
    );
  }

  function run(executable: string, args: readonly string[]) {
    calls.push([executable, ...args]);
    switch (basename(executable)) {
      case 'codesign':
        return codesign(args);
      case 'security':
        return answer(
          `  1) ${'0'.repeat(40)} "${IDENTITY(team)}"\n     1 valid identities found\n`,
        );
      case 'xcrun': {
        const output =
          args[args.lastIndexOf(args[0] === 'lipo' ? '-output' : '-o') + 1] ?? '';
        const inputs = args.filter(
          (arg) => arg.startsWith('/') && arg !== output && !arg.endsWith('.json'),
        );
        const text = inputs.map((path) => readFileSync(path, 'utf8')).join('');
        if (text.includes('SYNTAX ERROR'))
          return answer('', 'error: expected expression', 1);
        writeFileSync(
          output,
          `${args.find((arg) => arg.includes('apple-macosx')) ?? 'fat'}:${text}`,
        );
        return answer();
      }
      case 'clang': {
        const at = args.indexOf('-o') + 1;
        writeFileSync(args[at] ?? '', readFileSync(args[at + 1] ?? '', 'utf8'));
        return answer();
      }
      case 'osascript': {
        if (args.at(-1)?.includes('frontmostApplication'))
          return answer(`${front.pid}\n`);
        const known = [...registered].filter(
          ([path, id]) => id === args.at(-1) && existsSync(path),
        );
        return answer(JSON.stringify(known.map(([path]) => path)));
      }
      case 'lsregister': {
        const app = args[1] ?? '';
        if (args[0] === '-f')
          registered.set(
            app,
            plistValue(
              readFileSync(join(app, 'Contents', 'Info.plist'), 'utf8'),
              'CFBundleIdentifier',
            ) ?? '',
          );
        else registered.delete(app);
        return answer();
      }
      case 'ditto': {
        const [from = '', to = ''] = args.slice(-2);
        if (args.includes('-x')) cpSync(`${from}.contents`, to, { recursive: true });
        else cpSync(from, to, { recursive: true });
        return answer();
      }
      case 'plutil': {
        if (args[0] !== '-extract') return answer();
        const plist = readFileSync(args.at(-1) ?? '', 'utf8');
        return answer(`${plistValue(plist, args[1] ?? '') ?? ''}\n`);
      }
      case 'lsappinfo': {
        // A process that is no app gets an empty answer and code 0.
        const type = table.get(Number(args.at(-1)))?.type;
        return answer(
          type ? `\n !cgsConnection !signalled type="${type}" flavor=[ NULL ]\n` : '',
        );
      }
      case 'ps':
        return answer(
          [...table]
            .map(
              ([pid, { command, parent = 1 }]) =>
                `${String(pid).padStart(6)} ${args[1] === 'pid=,ppid=' ? parent : command}`,
            )
            .join('\n'),
        );
      default:
        return answer();
    }
  }
  const runner: MacosCommandRunner = {
    runCommand: async (executable, args) => run(executable, args),
  };

  return {
    calls,
    front,
    runner,
    registered,
    /** Processes by their ID. */
    processes: table,
    /** Skips LaunchServices and swaps directories without Apple's rename. */
    swap: {
      registerBundle: async () => undefined,
      forgetRegistration: async () => undefined,
      swapDirectories: async (from: string, to: string) => {
        const aside = `${to}.aside`;
        cpSync(to, aside, { recursive: true });
        rmSync(to, { recursive: true });
        cpSync(from, to, { recursive: true });
        rmSync(from, { recursive: true });
        cpSync(aside, from, { recursive: true });
        rmSync(aside, { recursive: true });
      },
    },
  };
}

/** launchd as a table of one job, over real files. */
export function fakeLaunchd() {
  let clock = 0;
  // Above every number a system gives out: the code under test sends real signals to processes.
  let next = 9_000_000;
  const state: {
    job: { program: string; path: string; pid: number | null } | undefined;
    bootstraps: number;
  } = { job: undefined, bootstraps: 0 };
  const answer = (stdout = '', stderr = '', exitCode = 0) => ({
    stdout,
    stderr,
    exitCode,
  });
  const programOf = (path: string) =>
    /<key>ProgramArguments<\/key>\s*<array>\s*<string>([^<]*)</.exec(
      readFileSync(path, 'utf8'),
    )?.[1];
  const adapter: LaunchdHostAdapter = {
    async runCommand(executable, args) {
      if (executable.endsWith('plutil')) {
        if (args[0] === '-lint') return answer();
        const path = args.at(-1) ?? '';
        const environment =
          /<key>EnvironmentVariables<\/key>\s*<dict>([\s\S]*?)<\/dict>/.exec(
            readFileSync(path, 'utf8'),
          )?.[1];
        const pairs = (environment ?? '').matchAll(
          /<key>([^<]*)<\/key>\s*<string>([^<]*)<\/string>/g,
        );
        return answer(
          JSON.stringify({
            ProgramArguments: [programOf(path)],
            EnvironmentVariables: Object.fromEntries(
              [...pairs].map(([, key, value]) => [key, value]),
            ),
          }),
        );
      }
      if (args[0] === 'bootstrap') {
        const path = args[2] ?? '';
        if (state.job?.pid) launchd.stopped?.(state.job.pid);
        state.bootstraps += 1;
        next += 1;
        state.job = { program: programOf(path) ?? '', path, pid: next };
        launchd.started?.();
        return answer();
      }
      if (args[0] === 'bootout') {
        if (state.job?.pid) launchd.stopped?.(state.job.pid);
        state.job = undefined;
        return answer();
      }
      if (args[0] === 'print' && /^(gui|user)\/\d+$/.test(args[1] ?? '')) return answer();
      if (!state.job) return answer('', 'Could not find service', 113);
      return answer(
        [
          `${args[1]} = {`,
          `\tpath = ${state.job.path}`,
          `\tstate = ${state.job.pid === null ? 'waiting' : 'running'}`,
          `\tprogram = ${state.job.program}`,
          ...(state.job.pid === null ? [] : [`\tpid = ${state.job.pid}`]),
          '\tlast exit code = (never exited)',
          '}',
        ].join('\n'),
      );
    },
    readFile: async (path) =>
      existsSync(path) ? new Uint8Array(readFileSync(path)) : null,
    async writeFileAtomic(path, content, { mode = 0o644 } = {}) {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, content);
      // The real one sets the mode itself; here the umask would change it.
      chmodSync(path, mode);
    },
    removeFile: async (path) => rmSync(path, { force: true }),
    canonicalPath: canonicalHostPath,
    inspectPath: async (path) =>
      existsSync(path)
        ? { kind: 'file', mode: statSync(path).mode & 0o777 }
        : { kind: 'missing' },
    now: () => clock,
    async sleep(ms) {
      clock += ms;
    },
  };
  const launchd: {
    readonly adapter: LaunchdHostAdapter;
    readonly state: typeof state;
    /** Called when a process has been started. */
    started?: (() => void) | undefined;
    /** Called when a process has ended. */
    stopped?: ((pid: number) => void) | undefined;
  } = { adapter, state };
  return launchd;
}
