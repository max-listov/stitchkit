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
          console.error(
            `[starter-lane] could not keep e2e evidence: ${String(copyError)}`,
          );
        },
      );
      console.error(`[starter-lane] e2e evidence kept in ${destination}`);
    }
    throw error;
  }
}

/**
 * The library's own browser checks on the packed local HEAD installed in `generated`: body retry
 * and zero-clone HTTP, and two pages of one room moved to a new web build.
 */
export async function runLibraryBrowserSmokes(input: {
  readonly repositoryRoot: string;
  readonly generated: string;
  readonly browser: StarterLaneBrowser;
  readonly env: Record<string, string | undefined>;
}): Promise<void> {
  const { repositoryRoot, generated, browser, env } = input;
  for (const name of ['browser-http-retry-smoke.ts', 'browser-client-update-smoke.ts']) {
    const script = join(repositoryRoot, 'packages/core/scripts', name);
    await runCommand(
      ['bun', script, `--starter-dir=${generated}`, `--browser=${browser}`],
      generated,
      env,
    );
  }
}
