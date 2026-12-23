/**
 * Check 6 (`deadReferences`) for `checkToolSurface`: portable `node:fs/promises`
 * glob traversal, in-memory sources, optional `preprocess`, and strict `ignore`
 * validation (`word → reason`, unused or collided entries fail).
 */
import { readdir, readFile, stat } from 'node:fs/promises';
import { join, relative, resolve } from 'node:path';
import { compareCodeUnits } from '../internal/canonical-json';
import { errnoOf } from '../internal/errno';
import type { ServiceDef } from '../server/types';
import { collectCliStreams } from '../tools/cli/stream-surface';
import {
  projectToolSurfaceEntries,
  type SurfaceRuntimeToolDefinition,
} from '../tools/internal/surface-projector';
import {
  collectSurfaceOperations,
  type ToolSurfaceFinding,
  type ToolSurfaceMcpSurface,
} from './tool-surface-checks';

/** Configuration for the `deadReferences` check. */
export interface ToolSurfaceDeadReferencesConfig {
  /** Root directory for `globs` (defaults to `process.cwd()`). */
  readonly cwd?: string;
  /** Portable relative glob patterns to scan on disk (Node + Bun). */
  readonly globs?: readonly string[];
  /** Additional in-memory text sources keyed by logical label (e.g. CLI help). */
  readonly sources?: Readonly<Record<string, string>>;
  /** Scan contract endpoint and runtime tool descriptions automatically. Default `true`. */
  readonly includeDescriptions?: boolean;
  /** Optional transform applied to each source text before scanning tokens. */
  readonly preprocess?: (text: string, source: string) => string;
  /** Pattern identifying tool-name-shaped tokens. Default snake_case identifiers. */
  readonly tokenPattern?: RegExp;
  /** Non-tool words explicitly allowed with a non-empty reason (`word → reason`). */
  readonly ignore?: Readonly<Record<string, string>>;
  /** Extra live tool names (e.g. native CLI commands) accepted as valid references. */
  readonly extraKnownTools?: readonly string[];
}

const DEFAULT_TOKEN_PATTERN = /\b[a-z][a-z0-9]*(?:_[a-z0-9]+)+\b/g;
const SKIPPED_DIRS = new Set(['.git', 'node_modules']);

function escapeRegexChar(ch: string): string {
  return ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Find the closing `}` matching `pattern[openIndex]` and split top-level comma alternatives. */
function splitBraceGroup(
  pattern: string,
  openIndex: number,
): { closeIndex: number; alternatives: string[] } | undefined {
  let depth = 0;
  let partStart = openIndex + 1;
  const alternatives: string[] = [];
  for (let i = openIndex; i < pattern.length; i += 1) {
    const ch = pattern[i];
    if (ch === '{') {
      depth += 1;
    } else if (ch === '}') {
      depth -= 1;
      if (depth === 0) {
        alternatives.push(pattern.slice(partStart, i));
        return { closeIndex: i, alternatives };
      }
    } else if (ch === ',' && depth === 1) {
      alternatives.push(pattern.slice(partStart, i));
      partStart = i + 1;
    }
  }
  return undefined;
}

function compileGlobBody(pattern: string): string {
  let regex = '';
  let index = 0;
  while (index < pattern.length) {
    const ch = pattern[index];
    if (ch === '*') {
      if (pattern[index + 1] === '*') {
        if (pattern[index + 2] === '/') {
          regex += '(?:.*/)?';
          index += 3;
        } else {
          regex += '.*';
          index += 2;
        }
      } else {
        regex += '[^/]*';
        index += 1;
      }
    } else if (ch === '?') {
      regex += '[^/]';
      index += 1;
    } else if (ch === '{') {
      const group = splitBraceGroup(pattern, index);
      if (group && group.alternatives.length > 1) {
        regex += `(?:${group.alternatives.map((alt) => compileGlobBody(alt)).join('|')})`;
        index = group.closeIndex + 1;
      } else {
        regex += '\\{';
        index += 1;
      }
    } else if (ch !== undefined) {
      regex += escapeRegexChar(ch);
      index += 1;
    }
  }
  return regex;
}

/** Portable glob matcher (`*`, `**`, `?`, nested `{a,b}`) without `Bun.Glob`. */
export function globToRegExp(pattern: string): RegExp {
  const normalized = pattern.replaceAll('\\', '/').replace(/^\.\//, '');
  return new RegExp(`^${compileGlobBody(normalized)}$`);
}

function staticGlobPrefix(pattern: string): string {
  const normalized = pattern.replaceAll('\\', '/').replace(/^\.\//, '');
  const segments = normalized.split('/');
  const prefix: string[] = [];
  for (const segment of segments) {
    if (/[*?{}[\]]/.test(segment)) break;
    prefix.push(segment);
  }
  return prefix.join('/');
}

function isEnoent(error: unknown): boolean {
  const code = errnoOf(error);
  return code === 'ENOENT' || code === 'ENOTDIR';
}

async function walkFilesPortable(
  root: string,
  prefixes: readonly string[],
): Promise<string[]> {
  const collected = new Set<string>();
  const visit = async (dir: string): Promise<void> => {
    const entries = await readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (SKIPPED_DIRS.has(entry.name)) continue;
        await visit(join(dir, entry.name));
      } else if (entry.isFile()) {
        collected.add(join(dir, entry.name));
      }
    }
  };

  const uniqueTargets = prefixes.includes('') ? [''] : [...new Set(prefixes)];
  for (const prefix of uniqueTargets) {
    const target = prefix ? join(root, prefix) : root;
    try {
      const info = await stat(target);
      if (info.isFile()) {
        collected.add(target);
      } else if (info.isDirectory()) {
        await visit(target);
      }
    } catch (error) {
      if (isEnoent(error)) continue;
      throw error;
    }
  }
  return [...collected].sort(compareCodeUnits);
}

function collectLiveToolNames(
  services: readonly ServiceDef[],
  runtimeTools: readonly SurfaceRuntimeToolDefinition[],
  mcpSurfaces: Readonly<Record<string, ToolSurfaceMcpSurface>> | undefined,
  extraKnownTools: readonly string[] | undefined,
): Set<string> {
  const names = new Set<string>(extraKnownTools ?? []);
  const collect = (
    svc: readonly ServiceDef[],
    rt: readonly SurfaceRuntimeToolDefinition[],
  ): void => {
    for (const transport of ['MCP', 'AGENT', 'CLI'] as const) {
      for (const tool of projectToolSurfaceEntries(
        { services: svc, runtimeTools: rt },
        transport,
        {
          assertNames: false,
          assertUniqueNames: false,
        },
      )) {
        names.add(tool.name);
      }
    }
    for (const streamName of collectCliStreams(svc).keys()) {
      names.add(streamName);
    }
  };
  collect(services, runtimeTools);
  for (const surface of Object.values(mcpSurfaces ?? {})) {
    collect(surface.services ?? services, surface.runtimeTools ?? runtimeTools);
  }
  return names;
}

/** Check 6: every tool-name-shaped token in scanned prose resolves to a live tool or a live justified ignore entry. */
export async function runDeadReferencesCheck(options: {
  readonly services: readonly ServiceDef[];
  readonly runtimeTools: readonly SurfaceRuntimeToolDefinition[];
  readonly mcpSurfaces?: Readonly<Record<string, ToolSurfaceMcpSurface>>;
  readonly config: ToolSurfaceDeadReferencesConfig;
}): Promise<ToolSurfaceFinding[]> {
  const { config } = options;
  const findings: ToolSurfaceFinding[] = [];
  const liveTools = collectLiveToolNames(
    options.services,
    options.runtimeTools,
    options.mcpSurfaces,
    config.extraKnownTools,
  );
  const ignore = config.ignore ?? {};
  const usedIgnore = new Set<string>();

  for (const [word, reason] of Object.entries(ignore).sort(([a], [b]) =>
    compareCodeUnits(a, b),
  )) {
    if (reason.trim().length === 0) {
      findings.push({
        check: 'deadReferences',
        subject: word,
        message: `Ignore entry "${word}" must state a non-empty reason`,
      });
    }
    if (liveTools.has(word)) {
      findings.push({
        check: 'deadReferences',
        subject: word,
        message: `Ignore entry "${word}" is now a real tool name — remove it from ignore`,
      });
    }
  }

  const texts = new Map<string, string>();
  if (config.globs && config.globs.length > 0) {
    const root = resolve(config.cwd ?? process.cwd());
    let rootExists = true;
    try {
      const info = await stat(root);
      if (!info.isDirectory()) rootExists = false;
    } catch (error) {
      if (isEnoent(error)) rootExists = false;
      else throw error;
    }
    if (!rootExists) {
      findings.push({
        check: 'deadReferences',
        subject: root,
        message: `deadReferences cwd "${root}" does not exist or is not a directory`,
      });
    } else {
      const globEntries = config.globs.map((pattern) => ({
        pattern,
        prefix: staticGlobPrefix(pattern),
        matcher: globToRegExp(pattern),
        matched: 0,
      }));
      const allFiles = await walkFilesPortable(
        root,
        globEntries.map((entry) => entry.prefix),
      );
      for (const file of allFiles) {
        const rel = relative(root, file).replaceAll('\\', '/');
        let hit = false;
        for (const entry of globEntries) {
          if (entry.matcher.test(rel)) {
            entry.matched += 1;
            hit = true;
          }
        }
        if (!hit) continue;
        texts.set(rel, await readFile(file, 'utf8'));
      }
      for (const entry of globEntries) {
        if (entry.matched === 0) {
          findings.push({
            check: 'deadReferences',
            subject: entry.pattern,
            message: `deadReferences matched 0 files under "${root}" for glob "${entry.pattern}"`,
          });
        }
      }
    }
  }

  for (const [label, content] of Object.entries(config.sources ?? {})) {
    texts.set(label, content);
  }

  if (config.includeDescriptions ?? true) {
    for (const op of collectSurfaceOperations(
      options.services,
      options.runtimeTools,
      options.mcpSurfaces,
    )) {
      const desc = op.methodDef ? op.methodDef.desc : op.runtimeDef?.description;
      if (desc) texts.set(`description:${op.key}`, desc);
    }
  }

  if (texts.size === 0) {
    findings.push({
      check: 'deadReferences',
      subject: 'sources',
      message:
        'deadReferences scanned 0 sources — pass globs, sources, or enable includeDescriptions',
    });
    return findings;
  }

  const basePattern = config.tokenPattern ?? DEFAULT_TOKEN_PATTERN;
  const flags = basePattern.flags.includes('g')
    ? basePattern.flags
    : `${basePattern.flags}g`;

  for (const label of [...texts.keys()].sort(compareCodeUnits)) {
    const raw = texts.get(label) ?? '';
    const text = config.preprocess ? config.preprocess(raw, label) : raw;
    const regex = new RegExp(basePattern.source, flags);
    const unknownInSource = new Set<string>();
    for (const match of text.matchAll(regex)) {
      const token = match[0];
      if (!token) continue;
      if (liveTools.has(token)) continue;
      if (Object.hasOwn(ignore, token)) {
        usedIgnore.add(token);
        continue;
      }
      unknownInSource.add(token);
    }
    for (const token of [...unknownInSource].sort(compareCodeUnits)) {
      findings.push({
        check: 'deadReferences',
        subject: `${label}:${token}`,
        message: `Unknown tool reference "${token}" in ${label}`,
        hint: 'Fix the tool name or add a reasoned entry to deadReferences.ignore.',
      });
    }
  }

  for (const word of Object.keys(ignore).sort(compareCodeUnits)) {
    if (!liveTools.has(word) && !usedIgnore.has(word)) {
      findings.push({
        check: 'deadReferences',
        subject: word,
        message: `Unused deadReferences ignore entry "${word}" did not appear in any scanned source — remove it`,
      });
    }
  }

  return findings;
}
