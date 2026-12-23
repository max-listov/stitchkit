import { appDeclaration } from '@app/config/declaration';
import { systemContract } from '@app/shared';
import AxeBuilder from '@axe-core/playwright';
import { expect, type Page, test } from '@playwright/test';
import { createClient, createHttpClient } from 'stitchkit';
import { loadToolingEnv } from '../scripts/tooling-env';

const toolingEnv = loadToolingEnv();

test('renders the hydrated starter application and catalogue', async ({ page }) => {
  await page.goto('/en');
  await expect(page.getByRole('heading', { level: 1 })).toContainText(
    'Build the product, not the plumbing',
  );
  await page.getByRole('link', { name: /UI system/ }).click();
  await expect(page).toHaveURL(/\/en\/ui\/components$/);
  await expect(page.getByRole('heading', { level: 1 })).toContainText('UI components');
});

test('switches the locale and refuses one it does not support', async ({ page }) => {
  await page.goto('/en');
  await page.getByRole('button', { name: 'Change language' }).click();
  await page.getByRole('menuitem', { name: 'Deutsch' }).click();
  await expect(page).toHaveURL(/\/de$/);
  await expect(page.locator('html')).toHaveAttribute('lang', 'de');
  await expect(page.getByRole('heading', { level: 1 })).toContainText(
    'Baue das Produkt, nicht die Infrastruktur',
  );

  await page.getByRole('button', { name: 'Change language' }).click();
  await page.getByRole('menuitem', { name: 'English' }).click();
  await expect(page).toHaveURL(/\/en$/);
  await expect(page.locator('html')).toHaveAttribute('lang', 'en');
  await expect(page.getByRole('heading', { level: 1 })).toContainText(
    'Build the product, not the plumbing',
  );

  const unsupported = await page.goto('/fr');
  expect(unsupported?.status()).toBe(404);
});

test('calls the live backend through the typed contract client', async () => {
  const client = createClient(
    systemContract,
    createHttpClient({
      baseUrl: `${toolingEnv.SMOKE_API_ORIGIN}/api`,
      credentials: 'omit',
    }),
  );

  // The release gate runs several isolated starters in parallel. A process can
  // pass readiness and still briefly lose the first new connection while the
  // host is saturated; retry the real typed call, while a dead backend still
  // fails within the bounded acceptance window.
  await expect(async () => {
    await expect(client.status()).resolves.toEqual({ status: 'ok' });
  }).toPass({ timeout: 5_000 });
});

test('a note posted in one tab reaches another through the web origin and the socket', async ({
  browser,
}) => {
  // The browser's own origin carries HTTP (`/api` is forwarded by the web
  // role) and the socket dials the API role; a post in one tab must reach a
  // second tab that never asked for it. The assertion requires both HTTP
  // forwarding on the web port and a working socket in the browser build.
  const writer = await browser.newPage();
  const reader = await browser.newPage();
  await Promise.all([writer.goto('/en'), reader.goto('/en')]);
  // Browser projects share the backend and can post in the same millisecond.
  const note = `note ${crypto.randomUUID()}`;
  await writer.getByRole('textbox', { name: 'Note' }).fill(note);
  await writer.getByRole('button', { name: 'Post' }).click();
  await expect(writer.getByText(note)).toBeVisible();
  await expect(reader.getByText(note)).toBeVisible({ timeout: 10_000 });
  await Promise.all([writer.close(), reader.close()]);
});

test('publishes complete page metadata', async ({ page }) => {
  await page.goto('/en/ui/themes');
  await expect(page).toHaveTitle(`Theme system · ${appDeclaration.identity.name}`);
  await expect(page.locator('link[rel="canonical"]')).toHaveAttribute(
    'href',
    /\/en\/ui\/themes$/,
  );
  await expect(page.locator('meta[property="og:description"]')).toHaveAttribute(
    'content',
    /View Transition/,
  );

  const imageUrl = await page
    .locator('meta[property="og:image"]')
    .getAttribute('content');
  expect(imageUrl).toBe(
    new URL('/api/og/en/themes', toolingEnv.SMOKE_WEB_ORIGIN).toString(),
  );
});

test('switches catalogue sections and component tabs', async ({ page }) => {
  await page.goto('/en/ui');
  await expect(page).toHaveURL(/\/en\/ui\/components$/);

  const navigationTrigger = page.getByRole('button', { name: 'Open navigation' });
  const mobileNavigation = await navigationTrigger.isVisible();
  if (mobileNavigation) await navigationTrigger.click();

  await expect(
    page.getByRole('link', { name: 'UI components', exact: true }),
  ).toHaveAttribute('aria-current', 'page');
  if (mobileNavigation)
    await page.getByRole('button', { name: 'Close navigation' }).click();
  await page.getByRole('tab', { name: 'Feedback' }).click();
  await expect(page.getByRole('tab', { name: 'Feedback' })).toHaveAttribute(
    'aria-selected',
    'true',
  );
  await page.getByRole('button', { name: 'Open project' }).click();
  await expect(page.getByText('Project opened')).toBeVisible();
  await page.getByRole('button', { name: 'Success toast' }).click();
  await expect(page.getByText('Changes saved')).toBeVisible();

  if (mobileNavigation) await navigationTrigger.click();
  await page.getByRole('link', { name: 'Theme system', exact: true }).click();
  await expect(page).toHaveURL(/\/en\/ui\/themes$/);
});

test('uses one matching focus border for inputs and textareas', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.goto('/en/ui/components');
  await page.getByRole('tab', { name: 'Forms' }).click();

  const input = page.getByLabel('Project name');
  const textarea = page.getByLabel('Description');
  const inputFocus = await input.evaluate((element) => {
    element.focus();
    const style = getComputedStyle(element);
    return {
      borderColor: style.borderColor,
      boxShadow: style.boxShadow,
      outlineStyle: style.outlineStyle,
    };
  });
  const textareaFocus = await textarea.evaluate((element) => {
    element.focus();
    const style = getComputedStyle(element);
    return {
      borderColor: style.borderColor,
      boxShadow: style.boxShadow,
      outlineStyle: style.outlineStyle,
    };
  });

  expect(textareaFocus).toEqual(inputFocus);
  expect(textareaFocus.boxShadow).toBe('none');
  expect(textareaFocus.outlineStyle).toBe('none');
});

test('has no serious accessibility violations on the main surfaces', async ({ page }) => {
  test.setTimeout(90_000);
  await page.emulateMedia({ reducedMotion: 'reduce' });

  for (const path of ['/en', '/en/ui/components', '/en/ui/themes', '/en/ui/blocks']) {
    await page.goto(path);
    await expect(page.locator('html')).not.toHaveClass(/theme-transitioning/);
    const results = await new AxeBuilder({ page }).analyze();
    const blocking = results.violations.filter(
      (violation) => violation.impact === 'critical' || violation.impact === 'serious',
    );
    expect(blocking, `${path}: ${blocking.map((item) => item.id).join(', ')}`).toEqual(
      [],
    );
  }
});

test('keeps the mobile surface inside the viewport', async ({ page }) => {
  await page.goto('/en/ui/blocks');
  // Query the visible landmark rather than getByTestId alone: during Next.js SSR
  // streaming a hidden streaming node can briefly carry the same data-testid.
  const content = page.getByRole('main');
  await expect(content).toHaveAttribute('data-testid', 'catalogue-content');
  await expect(content).toBeVisible();

  const viewport = await page.evaluate(() => ({
    horizontalOverflow: document.documentElement.scrollWidth - window.innerWidth,
    verticalOverflow: document.documentElement.scrollHeight - window.innerHeight,
  }));
  expect(viewport.horizontalOverflow).toBeLessThanOrEqual(1);
  expect(viewport.verticalOverflow).toBeLessThanOrEqual(1);

  const scrollSurface = await content.evaluate((element) => ({
    clientHeight: element.clientHeight,
    scrollHeight: element.scrollHeight,
  }));
  expect(scrollSurface.scrollHeight).toBeGreaterThan(scrollSurface.clientHeight);
});

test('keeps the desktop starter inside one viewport', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/en');
  const overflow = await page.evaluate(
    () => document.documentElement.scrollHeight - window.innerHeight,
  );
  expect(overflow).toBeLessThanOrEqual(1);
});

test('keeps the starter header clear of the hero heading on short desktop viewports', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 640 });
  await page.goto('/de');
  const languageButton = page.getByRole('button', { name: 'Change language' });
  await expect(languageButton).toBeVisible();

  const geometry = await page.evaluate(() => {
    const header = document.querySelector('header');
    const heading = document.querySelector('h1');
    if (!header || !heading) return null;
    return {
      headerBottom: header.getBoundingClientRect().bottom,
      headingTop: heading.getBoundingClientRect().top,
    };
  });
  if (!geometry) throw new Error('Expected header and h1 on starter page');
  expect(geometry.headingTop).toBeGreaterThanOrEqual(geometry.headerBottom);

  await languageButton.click();
  await page.getByRole('menuitem', { name: 'English' }).click();
  await expect(page).toHaveURL(/\/en$/);
});

test('keeps long localized navigation labels inside the mobile drawer', async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/de/ui/components');
  await page.getByRole('button', { name: 'Open navigation' }).click();

  const drawer = page.getByRole('dialog');
  await expect(drawer).toBeVisible();
  const overflow = await drawer.evaluate((element) => ({
    drawer: element.scrollWidth - element.clientWidth,
    labels: [...element.querySelectorAll('nav a span')].map(
      (label) => label.scrollWidth - label.clientWidth,
    ),
    page: document.documentElement.scrollWidth - window.innerWidth,
  }));

  expect(overflow.drawer).toBeLessThanOrEqual(1);
  expect(overflow.labels.every((value) => value <= 1)).toBe(true);
  expect(overflow.page).toBeLessThanOrEqual(1);
});

/**
 * Waits for the one rendered card. While the page streams, React keeps the server copy of it in a
 * hidden container beside the rendered one for a moment, so a single-element assertion can meet both.
 */
async function expectThemeHydrated(page: Page): Promise<void> {
  const selected = page.getByTestId('theme-state-selected');
  await expect(selected).toHaveCount(1);
  await expect(selected).not.toContainText('hydrating');
}

test('provides a server-first synchronized theme system', async ({
  browserName,
  context,
  page,
}) => {
  const consoleProblems: string[] = [];
  page.on('console', (message) => {
    if (message.type() === 'error' || message.type() === 'warning') {
      consoleProblems.push(message.text());
    }
  });

  await page.goto('/en/ui/themes');
  await expectThemeHydrated(page);
  await expect(page.locator('#theme-scope-light')).toHaveClass(/light/);
  await expect(page.locator('#theme-scope-dark')).toHaveClass(/dark/);

  const supportsViewTransitions = await page.evaluate(
    () => typeof document.startViewTransition === 'function',
  );
  if (supportsViewTransitions) {
    await page.getByRole('button', { name: 'Radial reveal', exact: true }).click();
    await page.getByRole('button', { name: '400 ms', exact: true }).click();
    await page.getByRole('button', { name: 'Dark', exact: true }).click();
    await expect(page.locator('html')).toHaveAttribute('data-theme-transition', 'radial');
    await expect(page.locator('html')).not.toHaveAttribute(
      'data-theme-transition',
      'radial',
    );
  }

  await page.getByRole('button', { name: 'Dark', exact: true }).click();
  await expect(page.locator('html')).toHaveClass(/dark/);
  await expect(page.locator('meta[name="theme-color"]')).toHaveAttribute(
    'content',
    '#242428',
  );
  await expect(
    page.getByAltText('Application shell selected by the resolved theme'),
  ).toHaveAttribute('src', '/theme-dark.svg');

  const secondPage = await context.newPage();
  await secondPage.goto('/en/ui/themes');
  await expect(secondPage.locator('html')).toHaveClass(/dark/);
  await expectThemeHydrated(secondPage);
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.getByRole('button', { name: 'Light', exact: true }).click();
  if (browserName === 'webkit') {
    // Playwright WebKit shares localStorage but does not dispatch cross-page storage events.
    await secondPage.reload();
  }
  await expect(secondPage.locator('html')).toHaveClass(/light/);

  await page.getByRole('button', { name: 'System', exact: true }).click();
  await expect(page.getByTestId('theme-state-selected')).toContainText('system');
  const themeCookie = (await context.cookies()).find(
    (cookie) => cookie.name === `${appDeclaration.identity.slug}-theme`,
  );
  expect(themeCookie?.value).toBe('system');
  await page.reload();
  const serverCookieState = page.getByTestId('theme-state-server-cookie');
  await expect(serverCookieState).toHaveCount(1);
  await expect(serverCookieState).toContainText('system');
  expect(
    consoleProblems.filter((message) =>
      /hydration|useServerInsertedHTML|inline script/i.test(message),
    ),
  ).toEqual([]);
});

test('falls back to an immediate theme update for reduced motion', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.goto('/en/ui/themes');
  await page.getByRole('button', { name: 'Dark', exact: true }).click();
  await expect(page.locator('html')).toHaveClass(/dark/);
  await expect(page.locator('html')).not.toHaveAttribute('data-theme-transition');
});
