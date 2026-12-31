/** The other commands of a Mac that building, installing and running an app needs. */
import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { z } from 'zod';
import type { MacosCommandResult } from '../../service-host/macos/runner';
import { parsePlist } from './plist';
import { answer, developerId, plistValue, type TestMacSignature } from './signatures';

/** A process of the Mac, by what its tools say about it. */
export interface TestMacProcess {
  /** The path of its program. */
  readonly command: string;
  /** Who signed it. A process that runs keeps it when its file changes. */
  readonly signature?: TestMacSignature;
  readonly parent?: number;
  /** How long it has run, as `ps` writes it: `1-02:03:04`. */
  readonly elapsed?: string;
  /** What `lsappinfo` calls an app: `Foreground`, `UIElement`. */
  readonly type?: string;
}

export interface ToolState {
  readonly team: string;
  readonly processes: ReadonlyMap<number, TestMacProcess>;
  readonly registered: Map<string, string>;
  /** The app the person works in. */
  readonly front: () => number | null;
}

/** `xcrun swiftc`, `lipo` and the like: the program is the text of its sources. */
function xcrun(args: readonly string[]): MacosCommandResult {
  if (args[0] === 'notarytool')
    return answer(JSON.stringify({ id: 'submission', status: 'Accepted' }));
  if (args[0] === 'stapler') return answer();
  const asked = xcode(args);
  if (asked) return asked;
  const output = args[args.lastIndexOf(args[0] === 'lipo' ? '-output' : '-o') + 1] ?? '';
  const inputs = args.filter(
    (arg) => arg.startsWith('/') && arg !== output && !arg.endsWith('.json'),
  );
  const text = inputs.map((path) => readFileSync(path, 'utf8')).join('');
  if (text.includes('SYNTAX ERROR')) return answer('', 'error: expected expression', 1);
  const target = args.find((arg) => arg.includes('apple-macosx')) ?? 'fat';
  writeFileSync(output, `${target}:${text}`, { mode: 0o755 });
  if (args.includes('-emit-const-values')) tellOfTypes(args, inputs);
  return answer();
}

const OutputFilesSchema = z.record(z.string(), z.record(z.string(), z.string()));
const DEVELOPER = '/Applications/Xcode.app/Contents/Developer';

/** What is asked of Xcode itself, and its tool that describes App Intents. */
function xcode(args: readonly string[]): MacosCommandResult | undefined {
  const [first, second] = args;
  if (first === '--find')
    return answer(`${DEVELOPER}/Toolchains/XcodeDefault.xctoolchain/usr/bin/${second}\n`);
  if (first === '--sdk') return answer(`${DEVELOPER}/${second}.sdk\n`);
  if (first === 'xcodebuild') return answer('Xcode 27.2\nBuild version 27C47\n');
  if (first !== 'appintentsmetadataprocessor') return undefined;
  const after = (flag: string) => args[args.indexOf(flag) + 1] ?? '';
  const told = readFileSync(after('--swift-const-vals-list'), 'utf8').trim().split('\n');
  const directory = join(after('--output'), 'Metadata.appintents');
  mkdirSync(directory, { recursive: true });
  writeFileSync(
    join(directory, 'extract.actionsdata'),
    told.map((path) => readFileSync(path, 'utf8')).join('\n'),
  );
  return answer();
}

/** What the compiler knows of the types that are App Intents, as a list for each file or one for all. */
function tellOfTypes(args: readonly string[], sources: readonly string[]): void {
  const intents = (path: string) =>
    [...readFileSync(path, 'utf8').matchAll(/struct (\w+): AppIntent\b/g)].map(
      ([, typeName]) => ({ typeName }),
    );
  const at = args.indexOf('-emit-const-values-path');
  if (at >= 0) {
    writeFileSync(args[at + 1] ?? '', JSON.stringify(sources.flatMap(intents)));
    return;
  }
  const map = OutputFilesSchema.parse(
    JSON.parse(readFileSync(args[args.indexOf('-output-file-map') + 1] ?? '', 'utf8')),
  );
  for (const path of sources) {
    const told = map[path]?.['const-values'];
    if (told !== undefined) writeFileSync(told, JSON.stringify(intents(path)));
  }
}

function clang(args: readonly string[]): MacosCommandResult {
  const at = args.indexOf('-o') + 1;
  const source = readFileSync(args[at + 1] ?? '', 'utf8');
  // What a launcher says about itself is text in the compiled file and bytes in its source.
  const manifest = /k_manifest\[\] = \{ ([^}]*) \}/.exec(source)?.[1] ?? '';
  const bytes = Buffer.from(manifest.replace(/0x|, /g, ''), 'hex');
  writeFileSync(args[at] ?? '', `${source}${bytes}`, { mode: 0o755 });
  return answer();
}

function plutil(args: readonly string[], stdin?: Uint8Array): MacosCommandResult {
  const path = args.at(-1) ?? '';
  if (args[0] === '-extract') return answer(`${plistValue(path, args[1] ?? '') ?? ''}\n`);
  if (path !== '-' && !existsSync(path))
    return answer('', `${path}: file does not exist or is not readable`, 1);
  try {
    const text =
      path === '-' ? new TextDecoder().decode(stdin) : readFileSync(path, 'utf8');
    const value = parsePlist(text);
    return answer(args[0] === '-lint' ? `${path}: OK\n` : JSON.stringify(value));
  } catch (error) {
    return answer('', `${path}: ${error instanceof Error ? error.message : error}`, 1);
  }
}

function lsregister(
  args: readonly string[],
  registered: Map<string, string>,
): MacosCommandResult {
  const app = args.at(-1) ?? '';
  if (args.includes('-u')) registered.delete(app);
  else if (args.includes('-f')) {
    if (!existsSync(join(app, 'Contents', 'Info.plist')))
      return answer('', `lsregister: ${app}: no Info.plist, so this is no app`, 1);
    registered.set(app, plistValue(app, 'CFBundleIdentifier') ?? '');
  }
  return answer();
}

function ps(
  args: readonly string[],
  processes: ToolState['processes'],
): MacosCommandResult {
  const columns = args[1] ?? '';
  const at = args.indexOf('-p');
  if (at >= 0) {
    const found = processes.get(Number(args[at + 1]));
    if (!found) return answer('', '', 1);
    if (columns === 'ppid=') return answer(`${found.parent ?? 1}\n`);
    return answer(
      `${columns === 'etime=' ? (found.elapsed ?? '01:00') : found.command}\n`,
    );
  }
  return answer(
    [...processes]
      .map(
        ([pid, { command, parent = 1 }]) =>
          `${String(pid).padStart(6)} ${columns === 'pid=,ppid=' ? parent : command}`,
      )
      .join('\n'),
  );
}

export function runTool(
  executable: string,
  args: readonly string[],
  { team, processes, registered, front }: ToolState,
  stdin?: Uint8Array,
): MacosCommandResult {
  switch (basename(executable)) {
    case 'security':
      return answer(
        `  1) ${'0'.repeat(40)} "${developerId(team)}"\n     1 valid identities found\n`,
      );
    case 'xcrun':
      return xcrun(args);
    case 'clang':
      return clang(args);
    case 'plutil':
      return plutil(args, stdin);
    case 'lsregister':
      return lsregister(args, registered);
    case 'ps':
      return ps(args, processes);
    case 'osascript': {
      if (args.at(-1)?.includes('frontmostApplication')) return answer(`${front()}\n`);
      // macOS names an app by its identifier only while the app is there.
      const known = [...registered].filter(
        ([path, id]) => id === args.at(-1) && existsSync(path),
      );
      return answer(JSON.stringify(known.map(([path]) => path)));
    }
    case 'ditto': {
      const [from = '', to = ''] = args.slice(-2);
      cpSync(args.includes('-x') ? `${from}.contents` : from, to, { recursive: true });
      return answer();
    }
    case 'lsappinfo': {
      // A process that is no app gets an empty answer and code 0.
      const type = processes.get(Number(args.at(-1)))?.type;
      return answer(
        type ? `\n !cgsConnection !signalled type="${type}" flavor=[ NULL ]\n` : '',
      );
    }
    default:
      return answer();
  }
}
