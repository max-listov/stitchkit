import type { OwnerSession } from '@app/shared';
import { expect, type Page, test } from '@playwright/test';

/** The page with answers of its own, so the test needs no password of the real owner. */
async function openOwnerPage(page: Page, state: OwnerSession['state']): Promise<void> {
  await page.route('**/api/owner/session', async (route) => {
    if (route.request().method() === 'GET') return route.fulfill({ json: { state } });
    return route.fulfill({
      status: 401,
      json: {
        error: {
          code: 'UNAUTHORIZED',
          message: 'The password is wrong',
          details: { issues: [{ path: 'password', message: 'passwordWrong' }] },
        },
      },
    });
  });
  await page.goto('/en/owner');
}

test('a wrong password is said at its field, and the field keeps the focus', async ({
  page,
}) => {
  await openOwnerPage(page, 'signed-out');
  const field = page.getByLabel('Password');
  await field.press('Enter');
  await expect(field).toHaveAccessibleDescription('Write the password');
  await field.fill('not this one');
  await field.press('Enter');
  await expect(field).toHaveAccessibleDescription('The password is wrong');
  await expect(field).toBeFocused();
});

test('a site without a password says how to make one', async ({ page }) => {
  await openOwnerPage(page, 'no-password');
  await expect(page.getByRole('main')).toContainText('bun run owner:password');
  await expect(page.getByLabel('Password')).toHaveCount(0);
});
