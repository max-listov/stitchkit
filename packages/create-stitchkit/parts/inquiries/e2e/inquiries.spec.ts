import { type Inquiry, type SendInquiry, SendInquirySchema } from '@app/shared';
import AxeBuilder from '@axe-core/playwright';
import { expect, test } from '@playwright/test';

test('the form says what is missing, and a lost answer does not cost the message', async ({
  page,
}) => {
  // Answered here, so the test leaves nothing in the list and tells nobody.
  const sent: SendInquiry[] = [];
  await page.route('**/api/inquiries', async (route) => {
    sent.push(SendInquirySchema.parse(route.request().postDataJSON()));
    if (sent.length === 1) return route.abort();
    return route.fulfill({ json: { received: true } });
  });
  await page.goto('/en/contact');
  const name = page.getByLabel('Name');
  const contact = page.getByLabel('Phone or email');
  const message = page.getByLabel('Message');
  const send = page.getByRole('button', { name: 'Send' });

  await name.fill('Ada');
  await send.press('Enter');
  await expect(contact).toBeFocused();
  await expect(contact).toHaveAccessibleDescription('Write how to reach you');
  await expect(message).toHaveAccessibleDescription('Write a message');
  expect(sent).toEqual([]);

  await contact.fill('ada@example.com');
  await message.fill('Two tables, please');
  await send.click();
  await expect(page.getByRole('alert').first()).toContainText('It was not sent');
  await expect(message).toHaveValue('Two tables, please');

  await send.click();
  await expect(page.getByText('Your message has arrived')).toBeVisible();
  await expect(message).toHaveValue('');
  expect(sent).toHaveLength(2);
  expect(sent[1]).toEqual(sent[0]);
});

test('the form has no serious accessibility violations', async ({ page }) => {
  await page.goto('/en/contact');
  await page.getByRole('button', { name: 'Send' }).click();
  const { violations } = await new AxeBuilder({ page }).analyze();
  const blocking = violations.filter(
    ({ impact }) => impact === 'critical' || impact === 'serious',
  );
  expect(blocking.map(({ id }) => id)).toEqual([]);
});

test('the owner reads an inquiry and why the message about it did not go out', async ({
  page,
}) => {
  const inquiry: Inquiry = {
    id: '1',
    createdAt: '2026-01-01T10:00:00.000Z',
    name: 'Ada',
    contact: 'ada@example.com',
    message: 'Two tables, please',
    notice: 'failing',
    noticeError: 'The address answered 503',
  };
  await page.route('**/api/owner/session', (route) =>
    route.fulfill({ json: { state: 'signed-in' } }),
  );
  await page.route('**/api/inquiries?*', (route) =>
    route.fulfill({ json: { items: [inquiry], total: 1 } }),
  );
  await page.goto('/en/owner');
  const list = page.getByRole('region', { name: 'Inquiries' });
  await expect(list).toContainText('Two tables, please');
  await expect(list).toContainText('Not sent yet, trying again');
  await expect(list).toContainText('The address answered 503');
});
