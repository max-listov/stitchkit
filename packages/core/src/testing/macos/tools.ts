/** The other commands of a Mac that building, installing and running an app needs. */
import { cpSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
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
  const output = args[args.lastIndexOf(args[0] === 'lipo' ? '-output' : '-o') + 1] ?? '';
  const inputs = args.filter(
    (arg) => arg.startsWith('/') && arg !== output && !arg.endsWith('.json'),
  );
  const text = inputs.map((path) => readFileSync(path, 'utf8')).join('');
  if (text.includes('SYNTAX ERROR')) return answer('', 'error: expected expression', 1);
  const target = args.find((arg) => arg.includes('apple-macosx')) ?? 'fat';
  writeFileSync(output, `${target}:${text}`, { mode: 0o755 });
  return answer();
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
