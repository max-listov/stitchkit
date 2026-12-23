/**
 * The examples a new reader copies first — the README Quick Start, the first app of
 * `getting-started.md`, the grammY adapter of the application kernel, the agent runtime's minimal
 * composition and the `createImplement` pair of the server guide — compile against the current
 * exports, and the two that are whole programs run. A first-path example that stops compiling, or
 * a client that calls a path its server does not serve, fails here instead of in a reader's shell.
 */
import { describe, expect, test } from 'bun:test';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import {
  compileSnippets,
  compileVirtualFiles,
  type GuideSnippet,
  guideSection,
  snippetContaining,
  TYPECHECK_TIMEOUT_MS,
  writeScratchProject,
} from './support/guide-snippets';
import { reapAfterEachTest, trackProcess } from './support/process-reaper';

reapAfterEachTest();

const CORE = join(import.meta.dir, '..');

/** The blocks of a section that name their file: one small project, keyed by that file. */
function projectFiles(snippets: readonly GuideSnippet[]): Map<string, string> {
  const files = new Map<string, string>();
  for (const snippet of snippets) {
    if (snippet.file !== undefined) files.set(snippet.file, snippet.text);
  }
  return files;
}

function compileProject(name: string, files: ReadonlyMap<string, string>): string[] {
  const virtual = new Map(
    [...files].map(([file, text]) => [join(CORE, `__guide_${name}`, file), text]),
  );
  return [...compileVirtualFiles(virtual).values()].flat();
}

const firstApp = () =>
  projectFiles(guideSection('docs/guide/getting-started.md', '## A first app'));
const quickStart = () => projectFiles(guideSection('README.md', '## Quick Start'));
/** The program `agent.ts` and the real-provider registry; the section's subsections are not it. */
const minimalAgent = (): GuideSnippet[] => {
  const section = guideSection('docs/guide/agent-runtime.md', '## Minimal composition');
  return [
    snippetContaining(section, '// agent.ts\n'),
    snippetContaining(section, 'openRouterProvider({'),
  ];
};

/** What the guide assumes the application already has around its grammY fragment. */
const GRAMMY_PRELUDE = `
import { Bot } from 'grammy'
import { grammyBotResources } from 'stitchkit/application/grammy'
import { createApplication, defineManagedResource } from 'stitchkit/application'
declare const env: { BOT_TOKEN: string }
declare const logger: { error(message: string, fields: object): void }
declare const database: ReturnType<typeof defineManagedResource>
declare const http: ReturnType<typeof defineManagedResource>
declare function stopProcess(error: unknown): void
`;

async function freePort(): Promise<number> {
  const probe = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch: () => new Response(),
  });
  const { port } = probe;
  await probe.stop(true);
  if (port === undefined) throw new Error('no port');
  return port;
}

async function runBun(root: string, file: string) {
  const child = Bun.spawn(['bun', 'run', file], {
    cwd: root,
    stdout: 'pipe',
    stderr: 'pipe',
  });
  trackProcess(child.pid);
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { stdout, stderr, exitCode };
}

const FIRST_APP = { server: 'src/server/index.ts', client: 'src/client/api.ts' };
const QUICK_START = { server: 'server/index.ts', client: 'client/api.ts' };

/** Serve the first app on a free port, run its client against it, and return the client's run. */
async function runFirstApp(files: ReadonlyMap<string, string>, layout = FIRST_APP) {
  const root = writeScratchProject(files);
  try {
    const server = Bun.spawn(['bun', 'run', layout.server], {
      cwd: root,
      stdout: 'pipe',
      stderr: 'pipe',
    });
    trackProcess(server.pid);
    const reader = server.stdout.getReader();
    let banner = '';
    while (!banner.includes('Listening on')) {
      const chunk = await reader.read();
      if (chunk.done)
        throw new Error(`server exited: ${await new Response(server.stderr).text()}`);
      banner += new TextDecoder().decode(chunk.value);
    }
    try {
      return { banner, client: await runBun(root, layout.client) };
    } finally {
      server.kill('SIGKILL');
      await server.exited;
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

const onPort = (files: ReadonlyMap<string, string>, port: number) =>
  new Map(
    [...files].map(([file, text]) => [file, text.replaceAll('3000', String(port))]),
  );

describe('first-path guide examples compile against the current exports', () => {
  test(
    'getting-started first app: contract, server and client',
    () => {
      const files = firstApp();
      expect([...files.keys()]).toEqual([
        'src/shared/contracts.ts',
        'src/server/index.ts',
        'src/client/api.ts',
      ]);
      expect(compileProject('first_app', files)).toEqual([]);
    },
    TYPECHECK_TIMEOUT_MS,
  );

  test(
    'README Quick Start: contract, server and client',
    () => {
      const files = quickStart();
      expect([...files.keys()]).toEqual([
        'shared/contracts.ts',
        'server/index.ts',
        'client/api.ts',
      ]);
      expect(compileProject('quick_start', files)).toEqual([]);
    },
    TYPECHECK_TIMEOUT_MS,
  );

  test(
    'agent runtime minimal composition and its real-provider registry',
    () => {
      const snippets = minimalAgent();
      expect(snippets.map((snippet) => snippet.file)).toEqual(['agent.ts', undefined]);
      expect(
        compileSnippets(
          snippets.map((snippet) => snippet.text),
          'minimal_agent',
        ),
      ).toEqual([[], []]);
    },
    TYPECHECK_TIMEOUT_MS,
  );

  test(
    'application kernel grammY adapter',
    () => {
      const fragment = snippetContaining(
        guideSection('docs/guide/application-kernel.md', '## Optional grammY adapter'),
        'grammyBotResources({',
      );
      expect(compileSnippets([GRAMMY_PRELUDE + fragment.text], 'kernel_grammy')).toEqual([
        [],
      ]);
    },
    TYPECHECK_TIMEOUT_MS,
  );

  test(
    'server createImplement and createScopedImplement',
    () => {
      const fixed = guideSection(
        'docs/guide/server.md',
        '### `createImplement` — a fixed context type',
      );
      const scoped = snippetContaining(
        guideSection(
          'docs/guide/server.md',
          '### Per-scope handler context — `createScopedImplement`',
        ),
        'createScopedImplement<{',
      );
      expect(fixed).toHaveLength(1);
      expect(
        compileSnippets(
          [...fixed.map((snippet) => snippet.text), scoped.text],
          'server_implement',
        ),
      ).toEqual([[], []]);
    },
    TYPECHECK_TIMEOUT_MS,
  );

  test(
    'a broken example is reported (negative control)',
    () => {
      const files = firstApp();
      const client = files.get('src/client/api.ts') ?? '';
      files.set('src/client/api.ts', `${client}\nawait api.remove({ id: '1' })\n`);
      expect(compileProject('first_app_broken', files).join('\n')).toContain(
        "Property 'remove' does not exist",
      );
    },
    TYPECHECK_TIMEOUT_MS,
  );
});

describe('first-path guide programs run', () => {
  test('the getting-started client reaches its server', async () => {
    const port = await freePort();
    const { banner, client } = await runFirstApp(onPort(firstApp(), port));
    expect(banner).toContain(`Listening on http://localhost:${port}`);
    expect(client.stderr).toBe('');
    expect(client.exitCode).toBe(0);
    expect(client.stdout).toContain('text: "hi"');
  }, 60_000);

  test('the README Quick Start client reaches its server', async () => {
    const port = await freePort();
    const { banner, client } = await runFirstApp(onPort(quickStart(), port), QUICK_START);
    expect(banner).toContain(`Listening on http://localhost:${port}`);
    expect(client.stderr).toBe('');
    expect(client.exitCode).toBe(0);
    expect(client.stdout).toContain('name: "Max"');
  }, 60_000);

  test('a client on a path the server does not serve fails (negative control)', async () => {
    const port = await freePort();
    const files = onPort(firstApp(), port);
    const client = files.get('src/client/api.ts') ?? '';
    files.set(
      'src/client/api.ts',
      client.replace(`localhost:${port}'`, `localhost:${port}/api'`),
    );
    const { client: run } = await runFirstApp(files);
    expect(run.exitCode).not.toBe(0);
    expect(run.stderr).toContain('UNKNOWN_OPERATION');
  }, 60_000);

  test('the minimal agent composition answers without a key', async () => {
    const [agent] = minimalAgent();
    if (agent?.file === undefined)
      throw new Error('the minimal composition names no file');
    const root = writeScratchProject(new Map([[agent.file, agent.text]]));
    try {
      const run = await runBun(root, agent.file);
      expect(run.stderr).toBe('');
      expect(run.exitCode).toBe(0);
      expect(run.stdout).toStartWith('success');
      expect(run.stdout).toContain('"shipped"');
      expect(run.stdout).toContain('Order 42 has shipped.');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 60_000);
});
