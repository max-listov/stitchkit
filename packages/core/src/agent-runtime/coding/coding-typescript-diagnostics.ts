import { existsSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { assertTimerMs } from '../../internal/deadline';
import { assertPositiveSafeInteger } from '../../internal/positive-integer';
import { runNativeCommand } from '../../process/command';
import type { AgentCodingWriteHooks } from './coding-tool-contract';

const DEFAULT_EXTENSIONS = ['.ts', '.tsx'] as const;
const DEFAULT_MAX_DIAGNOSTICS = 20;
const DEFAULT_TIMEOUT_MS = 15_000;
const MAX_TSC_OUTPUT_BYTES = 1_048_576;
const DEFAULT_UNAVAILABLE_MESSAGE =
  'TypeScript diagnostics unavailable. Run the package typecheck; this edit has not been verified.';

const TYPESCRIPT_SPECIFIER = 'typescript';

function stripAnsi(text: string): string {
  const esc = String.fromCharCode(0x1b);
  const pattern = new RegExp(`${esc}\\[[0-9;]*[A-Za-z]`, 'g');
  return text.replace(pattern, '');
}

interface TypeScriptDiagnosticLike {
  readonly file?: {
    readonly fileName: string;
    getLineAndCharacterOfPosition(pos: number): { line: number; character: number };
  };
  readonly start?: number;
  readonly code: number;
  readonly messageText: string | { readonly messageText: string };
}

interface TypeScriptLanguageServiceLike {
  getSyntacticDiagnostics(fileName: string): readonly TypeScriptDiagnosticLike[];
  getSemanticDiagnostics(fileName: string): readonly TypeScriptDiagnosticLike[];
  dispose(): void;
}

interface TypeScriptModuleLike {
  sys: {
    fileExists(fileName: string): boolean;
    readFile(fileName: string): string | undefined;
    readDirectory(
      rootDir: string,
      extensions?: readonly string[],
      excludes?: readonly string[],
      includes?: readonly string[],
      depth?: number,
    ): string[];
    getCurrentDirectory(): string;
    newLine: string;
    useCaseSensitiveFileNames: boolean;
  };
  readConfigFile(
    fileName: string,
    readFile: (path: string) => string | undefined,
  ): { config?: unknown; error?: TypeScriptDiagnosticLike };
  parseJsonConfigFileContent(
    json: unknown,
    host: unknown,
    basePath: string,
  ): { fileNames: string[]; options: Record<string, unknown> };
  ScriptSnapshot: {
    fromString(text: string): unknown;
  };
  getDefaultLibFilePath(options: Record<string, unknown>): string;
  createLanguageService(host: Record<string, unknown>): TypeScriptLanguageServiceLike;
  flattenDiagnosticMessageText(
    messageText: string | { readonly messageText: string } | undefined,
    newLine: string,
  ): string;
}

const TypeScriptModuleSchema = z.custom<TypeScriptModuleLike>(
  (value) =>
    typeof value === 'object' &&
    value !== null &&
    'sys' in value &&
    'readConfigFile' in value &&
    'parseJsonConfigFileContent' in value &&
    'ScriptSnapshot' in value &&
    'createLanguageService' in value &&
    'flattenDiagnosticMessageText' in value,
);

function loadOnDemand<T>(loader: () => Promise<T>): Promise<T> {
  return loader();
}

export interface AgentTypeScriptDiagnosticsConfig {
  /** File extensions checked after each write. Defaults to `['.ts', '.tsx']`. */
  extensions?: readonly string[];
  /** Maximum number of diagnostics returned for a single edit. Defaults to `20`. */
  maxDiagnostics?: number;
  /** Timeout in milliseconds when invoking a `tsc` binary. Defaults to `15_000`. */
  timeoutMs?: number;
  /** Explicit path to a `tsc` executable (preferred over PATH lookup when JS compiler API is absent). */
  tscPath?: string;
  /** Message returned when TypeScript or `tsconfig.json` is unavailable. */
  unavailableMessage?: string;
  /** Optional custom loader for a JS `typescript` compiler module (TypeScript 5/6 API). */
  loadTypeScript?: () => Promise<unknown>;
}

interface CachedProject {
  service: TypeScriptLanguageServiceLike;
  ts: TypeScriptModuleLike;
  configDir: string;
  trackedFiles: Set<string>;
  versions: Map<string, string>;
}

function findNearestFile(startDir: string, relativeFile: string): string | null {
  let directory = path.resolve(startDir);
  while (true) {
    const candidate = path.join(directory, relativeFile);
    if (existsSync(candidate)) return candidate;
    const parent = path.dirname(directory);
    if (parent === directory) return null;
    directory = parent;
  }
}

function fileVersionStamp(filePath: string): string {
  try {
    const stats = statSync(filePath);
    return `${stats.mtimeMs}:${stats.size}`;
  } catch {
    return 'missing';
  }
}

function formatDiagnosticsPlain(
  ts: TypeScriptModuleLike,
  configDir: string,
  diagnostics: readonly TypeScriptDiagnosticLike[],
  maxDiagnostics: number,
): string {
  const limited = diagnostics.slice(0, maxDiagnostics);
  const lines = limited.map((diag) => {
    const message = ts.flattenDiagnosticMessageText(diag.messageText, '\n');
    if (diag.file && diag.start !== undefined) {
      const pos = diag.file.getLineAndCharacterOfPosition(diag.start);
      const rel = path.relative(configDir, diag.file.fileName);
      return `${rel}(${pos.line + 1},${pos.character + 1}): error TS${diag.code}: ${message}`;
    }
    return `error TS${diag.code}: ${message}`;
  });
  if (diagnostics.length > maxDiagnostics) {
    lines.push(`... and ${diagnostics.length - maxDiagnostics} more diagnostic(s)`);
  }
  return stripAnsi(lines.join('\n'));
}

function unwrapTypeScriptModule(raw: unknown): TypeScriptModuleLike | null {
  const direct = TypeScriptModuleSchema.safeParse(raw);
  if (direct.success) return direct.data;
  if (typeof raw === 'object' && raw !== null && 'default' in raw) {
    const wrapped = TypeScriptModuleSchema.safeParse(raw.default);
    if (wrapped.success) return wrapped.data;
  }
  return null;
}

async function createTsProject(
  configPath: string,
  loadModule: () => Promise<unknown>,
): Promise<CachedProject | null> {
  const raw = await loadModule().catch(() => null);
  const ts = unwrapTypeScriptModule(raw);
  if (!ts) return null;
  const configDir = path.dirname(configPath);
  const readResult = ts.readConfigFile(configPath, (file) => ts.sys.readFile(file));
  if (readResult.error || !readResult.config) {
    throw new Error(`Unable to read tsconfig at ${configPath}`);
  }
  const parsed = ts.parseJsonConfigFileContent(readResult.config, ts.sys, configDir);
  const trackedFiles = new Set<string>(parsed.fileNames);
  const versions = new Map<string, string>();
  const host: Record<string, unknown> = {
    getScriptFileNames: () => [...trackedFiles],
    getScriptVersion: (fileName: string) =>
      versions.get(fileName) ?? fileVersionStamp(fileName),
    getScriptSnapshot: (fileName: string) => {
      if (!existsSync(fileName)) return undefined;
      return ts.ScriptSnapshot.fromString(readFileSync(fileName, 'utf8'));
    },
    getCurrentDirectory: () => configDir,
    getCompilationSettings: () => parsed.options,
    getDefaultLibFileName: (options: Record<string, unknown>) =>
      ts.getDefaultLibFilePath(options),
    fileExists: (fileName: string) => ts.sys.fileExists(fileName),
    readFile: (fileName: string) => ts.sys.readFile(fileName),
    readDirectory: (
      rootDir: string,
      exts?: readonly string[],
      excludes?: readonly string[],
      includes?: readonly string[],
      depth?: number,
    ) => ts.sys.readDirectory(rootDir, exts, excludes, includes, depth),
  };
  return {
    service: ts.createLanguageService(host),
    ts,
    configDir,
    trackedFiles,
    versions,
  };
}

function filterTscOutputForFile(
  rawOutput: string,
  configDir: string,
  editedFile: string,
  maxDiagnostics: number,
): string | null {
  const cleaned = stripAnsi(rawOutput).trim();
  if (!cleaned) return null;
  const targetRel = path.relative(configDir, editedFile).split(path.sep).join('/');
  const targetAbs = path.resolve(editedFile).split(path.sep).join('/');
  const lines = cleaned.split(/\r?\n/);
  const blocks: string[] = [];
  let current: string[] | null = null;
  const diagHeader = /^(.+?)\(\d+,\d+\):\s+(error|warning)\s+TS\d+:/;
  for (const line of lines) {
    const match = diagHeader.exec(line);
    if (match) {
      if (current) blocks.push(current.join('\n'));
      const diagFile = (match[1] ?? '').split(path.sep).join('/');
      const resolvedDiag = path.resolve(configDir, diagFile).split(path.sep).join('/');
      current = diagFile === targetRel || resolvedDiag === targetAbs ? [line] : null;
    } else if (current && /^\s+/.test(line)) {
      current.push(line);
    } else {
      if (current) blocks.push(current.join('\n'));
      current = null;
    }
  }
  if (current) blocks.push(current.join('\n'));
  if (blocks.length === 0) return null;
  const limited = blocks.slice(0, maxDiagnostics);
  if (blocks.length > maxDiagnostics) {
    limited.push(`... and ${blocks.length - maxDiagnostics} more diagnostic(s)`);
  }
  return limited.join('\n');
}

async function runTscDiagnostics(
  configPath: string,
  editedFile: string,
  options: {
    tscPath?: string;
    timeoutMs: number;
    maxDiagnostics: number;
    signal?: AbortSignal;
  },
): Promise<{ ok: true; diagnostics: string | null } | { ok: false }> {
  const configDir = path.dirname(configPath);
  const executable =
    options.tscPath ??
    findNearestFile(configDir, path.join('node_modules', '.bin', 'tsc')) ??
    'tsc';
  const result = await runNativeCommand({
    executable,
    args: ['--noEmit', '--pretty', 'false', '-p', configPath],
    cwd: configDir,
    envPolicy: 'ambient',
    capture: true,
    timeoutMs: options.timeoutMs,
    maxOutputBytes: MAX_TSC_OUTPUT_BYTES,
    ...(options.signal && { signal: options.signal }),
  }).catch(() => null);
  if (!result) return { ok: false };
  if (result.exitCode === 0) return { ok: true, diagnostics: null };
  const decoder = new TextDecoder();
  const combined = [decoder.decode(result.stdout), decoder.decode(result.stderr)]
    .filter(Boolean)
    .join('\n');
  if (!/TS\d+:/.test(combined)) return { ok: false };
  return {
    ok: true,
    diagnostics: filterTscOutputForFile(
      combined,
      configDir,
      editedFile,
      options.maxDiagnostics,
    ),
  };
}

/**
 * Post-write hook for `createAgentCodingTools` that runs the owning project's
 * TypeScript compiler diagnostics on `.ts`/`.tsx` edits and surfaces errors directly
 * in the tool output.
 */
export function createTypeScriptDiagnosticsHook(
  config: AgentTypeScriptDiagnosticsConfig = {},
): AgentCodingWriteHooks {
  const extensions = config.extensions ?? DEFAULT_EXTENSIONS;
  const maxDiagnostics = config.maxDiagnostics ?? DEFAULT_MAX_DIAGNOSTICS;
  const timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  assertPositiveSafeInteger('maxDiagnostics', maxDiagnostics);
  assertTimerMs('timeoutMs', timeoutMs, { absent: 'refused' });
  const unavailableMessage = config.unavailableMessage ?? DEFAULT_UNAVAILABLE_MESSAGE;
  const loadModule =
    config.loadTypeScript ??
    (() =>
      // load-on-demand: the TypeScript compiler is heavy and only needed when a `.ts`/`.tsx` file is edited.
      loadOnDemand(() => import(TYPESCRIPT_SPECIFIER)));

  const projects = new Map<string, Promise<CachedProject | null>>();

  const getProject = (configPath: string): Promise<CachedProject | null> => {
    let pending = projects.get(configPath);
    if (!pending) {
      pending = createTsProject(configPath, loadModule).catch((error: unknown) => {
        projects.delete(configPath);
        throw error;
      });
      projects.set(configPath, pending);
    }
    return pending;
  };

  return {
    async afterWrite(context) {
      const matchesExtension = extensions.some((ext) =>
        context.absolutePath.endsWith(ext),
      );
      if (!matchesExtension) return undefined;
      const configPath = findNearestFile(
        path.dirname(context.absolutePath),
        'tsconfig.json',
      );
      if (!configPath) return { diagnostics: unavailableMessage };
      try {
        if (!config.tscPath) {
          const project = await getProject(configPath);
          if (project) {
            project.trackedFiles.add(context.absolutePath);
            for (const tracked of project.trackedFiles) {
              project.versions.set(tracked, fileVersionStamp(tracked));
            }
            const diagnostics = [
              ...project.service.getSyntacticDiagnostics(context.absolutePath),
              ...project.service.getSemanticDiagnostics(context.absolutePath),
            ];
            if (diagnostics.length === 0) return undefined;
            return {
              diagnostics: formatDiagnosticsPlain(
                project.ts,
                project.configDir,
                diagnostics,
                maxDiagnostics,
              ),
            };
          }
        }
        const tscResult = await runTscDiagnostics(configPath, context.absolutePath, {
          ...(config.tscPath && { tscPath: config.tscPath }),
          timeoutMs,
          maxDiagnostics,
          ...(context.signal && { signal: context.signal }),
        });
        if (!tscResult.ok) return { diagnostics: unavailableMessage };
        return tscResult.diagnostics ? { diagnostics: tscResult.diagnostics } : undefined;
      } catch {
        return { diagnostics: unavailableMessage };
      }
    },
  };
}
