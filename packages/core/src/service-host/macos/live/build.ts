/** Compiles the live program: all of it once, then only what changed, or only new bodies. */
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { computeSha256Hex } from '../../artifact-manifest';
import { runOrRefuse, XCRUN_PATH } from '../app-command';
import { MacosAppError } from '../app-error';
import { createDefaultMacosCommandRunner, type MacosCommandRunner } from '../runner';
import {
  describeBuild,
  isSmallBuild,
  keepObjects,
  noteBuild,
  writeFilesChanged,
} from '../swift-cache';
import {
  COMPILE_TIMEOUT_MS,
  type MacosSwiftProgram,
  runSwiftCompiler,
} from '../swift-program';
import { readCompilerAnswer } from './answer';
import {
  type LiveMember,
  type LiveSource,
  readLiveSource,
  renderLiveReplacement,
  renderLiveSource,
  unreadLiveSource,
} from './plan';

const PARSE_TIMEOUT_MS = 30_000;
const PARSERS = 8;
/** The file of `stitchkit-macos` that takes the new code inside the running app. */
export const LIVE_RUNTIME = 'StitchLiveReload.swift';
/** Set in a live build, for the app's own lines about it. */
const LIVE_FLAG = ['-D', 'STITCH_LIVE'];

/** One file of the program as it is now. */
export interface LiveFile {
  readonly name: string;
  /** Where it was read from; absent for a generated one. */
  readonly path?: string;
  readonly text: string;
}

export interface LiveCompiler {
  /** The files of a program, refused when two have the same name. */
  read(program: Omit<MacosSwiftProgram, 'kind'>): Promise<LiveFile[]>;
  /** Takes files apart; a file that was seen before is not parsed again. */
  parse(files: readonly LiveFile[]): Promise<Map<string, LiveSource>>;
  /** Compiles the program, only what changed since the last time. Answers where it is. */
  compile(files: readonly LiveFile[]): Promise<string>;
  /** Compiles new bodies for the program that was compiled last. */
  replace(
    changes: readonly {
      readonly file: LiveFile;
      readonly members: readonly LiveMember[];
    }[],
  ): Promise<string>;
}

export function createLiveCompiler(options: {
  readonly directory: string;
  readonly moduleName: string;
  readonly minimumSystem: string;
  readonly flags: readonly string[];
  /** How long a build of many files waits for its turn. */
  readonly turn: Pick<MacosSwiftProgram, 'queueWaitMs'>;
  /** The caller's own. Without one a build of many files waits for its turn where there is a queue. */
  readonly runner: MacosCommandRunner | undefined;
  readonly onLargeBuild: () => void;
}): LiveCompiler {
  const { directory, moduleName, minimumSystem, flags } = options;
  const runner = options.runner ?? createDefaultMacosCommandRunner();
  const sources = join(directory, 'sources');
  const objects = join(directory, 'objects');
  const parsing = join(directory, 'parse');
  const replacements = join(directory, 'replacements');
  const program = join(directory, moduleName);
  const parsed = new Map<string, LiveSource>();
  /** Never begins again: a running app takes a library of the same name for the one it has. */
  let sequence = 0;
  let cleared = false;

  const machine = process.arch === 'arm64' ? 'arm64' : 'x86_64';
  const common = [
    'swiftc',
    ...['-swift-version', '6', '-parse-as-library', '-Onone', ...LIVE_FLAG],
    ...['-target', `${machine}-apple-macosx${minimumSystem}`],
  ];
  /** The conditions of the program: they decide which declarations are there at all. */
  const conditions = flags.flatMap((flag, index) =>
    flag === '-D' ? [flag, flags[index + 1] ?? ''] : /^-D./.test(flag) ? [flag] : [],
  );

  /** What the compiler says about a copy is said about the file the person edits. */
  function aboutOriginals(error: unknown, files: readonly LiveFile[]): unknown {
    if (!(error instanceof MacosAppError)) return error;
    let message = error.message;
    for (const { name, path } of files)
      for (const copies of [sources, parsing])
        if (path) message = message.replaceAll(join(copies, name), path);
    return new MacosAppError(error.code, message, { cause: error });
  }

  async function parseOne(file: LiveFile): Promise<LiveSource> {
    const digest = computeSha256Hex(file.text);
    const known = parsed.get(digest);
    if (known) return known;
    const path = join(parsing, file.name);
    await writeFile(path, file.text);
    try {
      const answer = await runOrRefuse(
        runner,
        XCRUN_PATH,
        [
          ...['swiftc', '-frontend', '-dump-parse', '-dump-ast-format', 'json'],
          ...['-swift-version', '6', '-parse-as-library', ...LIVE_FLAG, ...conditions],
          path,
        ],
        { timeoutMs: PARSE_TIMEOUT_MS },
      );
      const seen = readCompilerAnswer(answer);
      const live =
        seen === undefined
          ? unreadLiveSource(file.text)
          : readLiveSource(file.text, seen);
      parsed.set(digest, live);
      return live;
    } catch (error) {
      throw aboutOriginals(error, [file]);
    } finally {
      await rm(path, { force: true });
    }
  }

  async function parse(files: readonly LiveFile[]): Promise<Map<string, LiveSource>> {
    await mkdir(parsing, { recursive: true });
    const answers = new Map<string, LiveSource>();
    const waiting = [...files];
    const work = async () => {
      for (let file = waiting.shift(); file; file = waiting.shift())
        answers.set(file.name, await parseOne(file));
    };
    await Promise.all(Array.from({ length: PARSERS }, work));
    return answers;
  }

  return {
    parse,

    async read(swift) {
      const files: LiveFile[] = await Promise.all(
        swift.sources.map(async (path) => ({
          name: basename(path),
          path,
          text: await readFile(path, 'utf8'),
        })),
      );
      for (const [name, text] of Object.entries(swift.generated ?? {}))
        files.push({ name, text });
      const names = new Set(files.map(({ name }) => name));
      const refuse = (message: string) =>
        new MacosAppError('INVALID_CONFIG', `runMacosAppLive: ${message}`);
      if (names.size !== files.length)
        throw refuse('two Swift files of one module have the same name');
      if (!names.has(LIVE_RUNTIME))
        throw refuse('the sources need macosLiveSources() of stitchkit-macos');
      return files;
    },

    async compile(files) {
      const live = await parse(files);
      if (!cleared) await rm(replacements, { recursive: true, force: true });
      cleared = true;
      const copies = await writeFilesChanged(
        sources,
        Object.fromEntries(
          files.map(({ name, text }) => {
            const source = name === LIVE_RUNTIME ? undefined : live.get(name);
            return [name, source ? renderLiveSource(text, source) : text];
          }),
        ),
      );
      const settings = [
        ...common,
        ...['-module-name', moduleName],
        ...['-emit-module-path', join(objects, `${moduleName}.swiftmodule`)],
        ...['-emit-module', '-emit-executable'],
        // Every function can get another body, also a private one, from outside the module.
        ...['-Xfrontend', '-enable-implicit-dynamic'],
        ...['-Xfrontend', '-enable-private-imports'],
        ...['-Xlinker', '-interposable'],
        ...flags,
      ];
      const kept = await keepObjects(directory, copies);
      const args = [...settings, ...kept, ...copies, '-o', program];
      try {
        const build = await describeBuild(settings, copies);
        const isSmall = await isSmallBuild(directory, build);
        const { runner: own, onLargeBuild, turn } = options;
        const input = {
          ...{ moduleName, runner: own, program: turn },
          ...{ isWatched: true, onLargeBuild },
        };
        await runSwiftCompiler(input, args, { byFile: true, isSmall });
        await noteBuild(directory, build);
      } catch (error) {
        throw aboutOriginals(error, files);
      }
      return program;
    },

    async replace(changes) {
      sequence += 1;
      const work = join(replacements, String(sequence));
      await mkdir(work, { recursive: true });
      const paths: string[] = [];
      for (const [index, { file, members }] of changes.entries()) {
        const path = join(work, `Live${sequence}_${index}.swift`);
        const { name: fileName, text: source } = file;
        await writeFile(
          path,
          renderLiveReplacement({
            ...{ source, fileName, moduleName, members },
            mark: `${sequence}_${index}`,
          }),
        );
        paths.push(path);
      }
      const library = join(work, `Live${sequence}.dylib`);
      await runOrRefuse(
        runner,
        XCRUN_PATH,
        [
          ...common,
          ...conditions,
          ...['-module-name', `Live${sequence}`, '-emit-library', '-I', objects],
          ...['-Xlinker', '-undefined', '-Xlinker', 'dynamic_lookup'],
          ...paths,
          ...['-o', library],
        ],
        { timeoutMs: COMPILE_TIMEOUT_MS },
      );
      return library;
    },
  };
}
