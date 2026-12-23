import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { z } from 'zod';

const ProcessReportSchema = z.object({
  header: z.object({ glibcVersionRuntime: z.string().optional() }),
});

/** The formatter a scaffold runs over the finished tree. */
export interface ProjectFormatter {
  /** The native Biome executable. */
  readonly binary: string;
  /** How long it may run before it is killed and the scaffold rolls back. */
  readonly timeoutMs: number;
}

/**
 * The native Biome executable of the generator's own dependency.
 *
 * Biome's `bin/biome` is a Node launcher that spawns this binary as a child; a
 * timeout would kill the launcher and leave the native process running. The
 * distribution package is therefore resolved here, by the names Biome
 * publishes: `@biomejs/cli-<platform>-<arch>`, with a `-musl` suffix on a Linux
 * without glibc.
 */
function nativeBiome(): string {
  const requireBiome = createRequire(import.meta.resolve('@biomejs/biome/bin/biome'));
  const musl =
    process.platform === 'linux' &&
    ProcessReportSchema.parse(process.report.getReport()).header.glibcVersionRuntime ===
      undefined;
  const distribution = `@biomejs/cli-${process.platform}-${process.arch}${musl ? '-musl' : ''}`;
  return requireBiome.resolve(
    `${distribution}/biome${process.platform === 'win32' ? '.exe' : ''}`,
  );
}

export function defaultProjectFormatter(): ProjectFormatter {
  return { binary: nativeBiome(), timeoutMs: 15_000 };
}

/**
 * How `stitchdevkit/quality/biome` formats. A project extends that preset, and the preset arrives
 * with the install, after the scaffold is formatted. A test holds the two together.
 */
export const PRESET_FORMAT = {
  markdown: { parser: { frontmatter: true }, formatter: { enabled: false } },
  formatter: {
    enabled: true,
    formatWithErrors: false,
    indentStyle: 'space',
    indentWidth: 2,
    lineEnding: 'lf',
    lineWidth: 90,
    attributePosition: 'auto',
    bracketSameLine: false,
    bracketSpacing: true,
    useEditorconfig: true,
  },
  javascript: {
    globals: ['Bun'],
    formatter: {
      jsxQuoteStyle: 'single',
      quoteProperties: 'asNeeded',
      trailingCommas: 'all',
      semicolons: 'always',
      arrowParentheses: 'always',
      bracketSameLine: false,
      quoteStyle: 'single',
      attributePosition: 'auto',
      bracketSpacing: true,
    },
  },
  assist: { enabled: true, actions: { source: { organizeImports: 'on' } } },
};

const ProjectConfigurationSchema = z.looseObject({
  $schema: z.string().optional(),
  files: z.looseObject({ includes: z.array(z.string()).default(['**']) }),
  css: z.unknown().optional(),
});

/** The part of a project's configuration that formats, without what is not installed yet. */
function formattingOf(source: string): string {
  const { $schema, files, css } = ProjectConfigurationSchema.parse(JSON.parse(source));
  return JSON.stringify({
    $schema,
    ...PRESET_FORMAT,
    // The rules in `.devkit` are compared byte for byte with what StitchDevKit writes.
    files: { ...files, includes: [...files.includes, '!!**/.devkit', '!!biome.json'] },
    css,
  });
}

/**
 * Format the finished project and organise its imports as its own Biome
 * configuration does. Lint fixes stay with the project's `lint`; the formatter only
 * makes the materialised text match the configuration it ships with.
 */
export function formatProject(destination: string, formatter: ProjectFormatter): void {
  const configuration = join(destination, 'biome.json');
  if (!existsSync(configuration)) return;
  const own = readFileSync(configuration, 'utf8');
  writeFileSync(configuration, formattingOf(own));
  execFileSync(formatter.binary, ['check', '--write', '--linter-enabled=false', '.'], {
    cwd: destination,
    stdio: ['ignore', 'pipe', 'pipe'],
    encoding: 'utf8',
    timeout: formatter.timeoutMs,
    killSignal: 'SIGKILL',
    maxBuffer: 1024 * 1024,
  });
  writeFileSync(configuration, own);
}
