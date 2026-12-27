import { appDeclaration } from '@app/config/declaration';
import { systemContract } from '@app/shared';
import AxeBuilder from '@axe-core/playwright';
import { expect, test } from '@playwright/test';
import { createClient, createHttpClient } from 'stitchkit';
import { loadToolingEnv } from '../scripts/tooling-env';

const toolingEnv = loadToolingEnv();

test('opens on the name of the project and says that the server is live', async ({
  page,
}) => {
  await page.goto('/en');
  await expect(page.getByRole('heading', { level: 1 })).toHaveText(
    appDeclaration.identity.name,
  );
  // Written only by a value that came over the socket: the page's own origin is
  // admitted by the API role, and the browser build carries a working client.
  await expect(page.getByRole('status')).toHaveText('Online', { timeout: 10_000 });
});

test('says so when the socket is refused', async ({ page }) => {
  await page.route('**/socket.io/**', (route) => route.abort());
  await page.routeWebSocket(/\/socket\.io\//, (socket) => socket.close());
  await page.goto('/en');
  await expect(page.getByRole('status')).toHaveText('No connection', { timeout: 20_000 });
});

test('switches the locale and refuses one it does not support', async ({ page }) => {
  await page.goto('/en');
  await page.getByRole('button', { name: 'Change language' }).click();
  await page.getByRole('menuitem', { name: 'Deutsch' }).click();
  await expect(page).toHaveURL(/\/de$/);
  await expect(page.locator('html')).toHaveAttribute('lang', 'de');
  await expect(page.getByRole('main')).toContainText(
    appDeclaration.identity.description.de,
  );

  await page.getByRole('button', { name: 'Change language' }).click();
  await page.getByRole('menuitem', { name: 'English' }).click();
  await expect(page).toHaveURL(/\/en$/);
  await expect(page.locator('html')).toHaveAttribute('lang', 'en');
  await expect(page.getByRole('main')).toContainText(
    appDeclaration.identity.description.en,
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

test('publishes complete page metadata', async ({ page }) => {
  await page.goto('/en');
  await expect(page).toHaveTitle(appDeclaration.identity.name);
  await expect(page.locator('link[rel="canonical"]')).toHaveAttribute('href', /\/en$/);
  await expect(page.locator('meta[property="og:description"]')).toHaveAttribute(
    'content',
    appDeclaration.identity.description.en,
  );
  const imageUrl = await page
    .locator('meta[property="og:image"]')
    .getAttribute('content');
  expect(imageUrl).toBe(
    new URL('/api/og/en/home', toolingEnv.SMOKE_WEB_ORIGIN).toString(),
  );
});

test('has no serious accessibility violations in either theme', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.goto('/en');
  for (const theme of ['Light', 'Dark']) {
    await page.getByRole('button', { name: /^Theme:/ }).click();
    await page.getByRole('menuitem', { name: theme }).click();
    await expect(page.getByRole('menu')).toBeHidden();
    await expect(page.locator('html')).toHaveClass(new RegExp(theme.toLowerCase()));
    await expect(page.locator('html')).not.toHaveClass(/theme-transitioning/);
    const results = await new AxeBuilder({ page }).analyze();
    const blocking = results.violations.filter(
      ({ impact }) => impact === 'critical' || impact === 'serious',
    );
    const detail = blocking
      .map(
        (violation) =>
          `${theme} ${violation.id}: ${violation.nodes.map((node) => `${node.html} (${node.failureSummary ?? ''})`).join(' | ')}`,
      )
      .join('\n');
    expect(
      blocking.map(({ id }) => id),
      detail,
    ).toEqual([]);
  }
});

test('stays inside the viewport on a narrow screen', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 640 });
  await page.goto('/de');
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - window.innerWidth,
  );
  expect(overflow).toBeLessThanOrEqual(1);
});
