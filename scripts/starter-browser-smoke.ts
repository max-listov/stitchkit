import { cp } from 'node:fs/promises';
import { join } from 'node:path';
import type { StarterLaneBrowser } from './starter-lane-options';

async function runCommand(
  command: string[],
  cwd: string,
  env: Record<string, string | undefined>,
): Promise<void> {
  const child = Bun.spawn(command, {
    cwd,
    env,
    stdin: 'inherit',
    stdout: 'inherit',
    stderr: 'inherit',
  });
  const exitCode = await child.exited;
  if (exitCode !== 0) {
    throw new Error(`${command.join(' ')} failed with exit code ${exitCode}`);
  }
}

/** Install the selected Playwright browsers and run the starter's e2e suite with failure traces. */
export async function runStarterBrowserSuite(input: {
  readonly browser: StarterLaneBrowser;
  readonly generated: string;
  readonly mode: 'target' | 'head';
  readonly variant: string;
  readonly evidenceDir: string | undefined;
  readonly env: Record<string, string | undefined>;
}): Promise<void> {
  const { browser, generated, mode, variant, evidenceDir, env } = input;
  const browserNames = browser === 'all' ? ['chromium', 'webkit'] : [browser];
  await runCommand(['bunx', 'playwright', 'install', ...browserNames], generated, env);
  const browserProjects =
    browser === 'chromium'
      ? ['--project=chromium', '--project=mobile-chromium']
      : browser === 'webkit'
        ? ['--project=webkit']
        : [];
  try {
    await runCommand(['bun', 'run', 'e2e', ...browserProjects], generated, env);
  } catch (error) {
    // The workspace is removed when the lane ends; the traces of a failed run are the
    // only account of it, so they leave first.
    if (evidenceDir) {
      const destination = join(evidenceDir, `${mode}-${variant}-${browser}`);
      await cp(join(generated, 'test-results'), destination, { recursive: true }).catch(
        (copyError: unknown) => {
          console.error(`[starter-lane] could not keep e2e evidence: ${String(copyError)}`);
        },
      );
      console.error(`[starter-lane] e2e evidence kept in ${destination}`);
    }
    throw error;
  }
}

/**
 * Exercise `stitchkit/http` body-retry and zero-clone behaviour in real Chromium/WebKit
 * against a live HTTP/1.1 server using the packed local HEAD installed in `generated`.
 */
export async function runBrowserHttpRetrySmoke(input: {
  readonly repositoryRoot: string;
  readonly generated: string;
  readonly browser: StarterLaneBrowser;
  readonly env: Record<string, string | undefined>;
}): Promise<void> {
  const script = join(
    input.repositoryRoot,
    'packages/core/scripts/browser-http-retry-smoke.ts',
  );
  await runCommand(
    ['bun', script, `--starter-dir=${input.generated}`, `--browser=${input.browser}`],
    input.generated,
    input.env,
  );
}
