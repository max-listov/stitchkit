/** Playwright from a generated starter, which is where this repository has browsers at all. */
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

export type BrowserTarget = 'chromium' | 'webkit';
export type BrowserChoice = BrowserTarget | 'all';

export interface PlaywrightRequestLike {
  url(): string;
  postData(): string | null;
  failure(): { errorText?: string } | null;
}

export interface PlaywrightPageLike {
  on(
    event: 'request' | 'requestfailed',
    listener: (request: PlaywrightRequestLike) => void,
  ): void;
  on(event: 'pageerror', listener: (error: Error) => void): void;
  goto(url: string): Promise<unknown>;
  evaluate(expression: string): Promise<unknown>;
  waitForFunction(expression: string): Promise<unknown>;
}

export interface PlaywrightBrowserLike {
  newPage(): Promise<PlaywrightPageLike>;
  /** A context has storage of its own, as a second person's browser does. */
  newContext(): Promise<{ newPage(): Promise<PlaywrightPageLike> }>;
  close(): Promise<void>;
}

export interface PlaywrightLauncherLike {
  launch(): Promise<PlaywrightBrowserLike>;
}

function isLauncher(value: unknown): value is PlaywrightLauncherLike {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof Reflect.get(value, 'launch') === 'function'
  );
}

export async function loadBrowserLauncher(
  starterDir: string,
  name: BrowserTarget,
): Promise<PlaywrightLauncherLike> {
  const req = createRequire(join(starterDir, 'package.json'));
  const modulePath = req.resolve('@playwright/test');
  // biome-ignore lint/plugin/no-unapproved-dynamic-import: the caller names the installed browser driver.
  const loaded: unknown = await import(pathToFileURL(modulePath).href);
  if (typeof loaded !== 'object' || loaded === null) {
    throw new Error(`Could not load @playwright/test from ${modulePath}`);
  }
  const launcher = Reflect.get(loaded, name);
  if (!isLauncher(launcher)) {
    throw new Error(
      `@playwright/test from ${modulePath} does not export ${name}.launch()`,
    );
  }
  return launcher;
}
