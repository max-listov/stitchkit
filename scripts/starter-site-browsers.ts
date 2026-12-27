import { join, resolve } from 'node:path';
import { type Browser, type BrowserType, chromium, devices, webkit } from 'playwright';
import {
  browserEngines,
  type StarterLaneBrowser,
  type StarterLaneMode,
} from './starter-lane-options';
import { expectSame, HOME, proveSite, type SiteVisitors } from './starter-site';
import { ask } from './starter-stand';

/** A new site in the browsers of its visitors, on a desktop and on a phone. */

type Look = { name: string; engine: BrowserType; options: object };
const LOOKS: Record<Exclude<StarterLaneBrowser, 'all'>, readonly Look[]> = {
  chromium: [
    { name: 'chromium', engine: chromium, options: {} },
    { name: 'mobile-chromium', engine: chromium, options: devices['Pixel 7'] ?? {} },
  ],
  webkit: [
    { name: 'webkit', engine: webkit, options: {} },
    { name: 'mobile-webkit', engine: webkit, options: devices['iPhone 14'] ?? {} },
  ],
};

function looksOf(browser: StarterLaneBrowser): readonly Look[] {
  return browser === 'all' ? [...LOOKS.chromium, ...LOOKS.webkit] : LOOKS[browser];
}

async function inEveryBrowser(
  browser: StarterLaneBrowser,
  check: (open: Browser, look: Look) => Promise<void>,
): Promise<void> {
  for (const look of looksOf(browser)) {
    const open = await look.engine.launch();
    try {
      await check(open, look);
    } catch (cause) {
      throw new Error(`The site failed in ${look.name}`, { cause });
    } finally {
      await open.close();
    }
  }
}

/** A page in this browser, and what it complained about. */
async function visit(open: Browser, look: Look, address: string, options = {}) {
  const context = await open.newContext({ ...look.options, ...options });
  const page = await context.newPage();
  const complaints: string[] = [];
  page.on('pageerror', (error) => void complaints.push(error.message));
  page.on('console', (message) => {
    if (message.type() === 'error') complaints.push(message.text());
  });
  await page.goto(address);
  return { page, complaints };
}

const inquiry = { Name: 'Jürgen', Phone: '+49 30 1234567', Message: 'Grüß Gott!' };

async function readFiles(browser: StarterLaneBrowser, address: string): Promise<void> {
  await inEveryBrowser(browser, async (open, look) => {
    const { page, complaints } = await visit(open, look, address);
    await page.getByRole('heading', { level: 1, name: HOME }).waitFor();
    await page.getByRole('link', { name: 'Deutsch' }).click();
    await page.getByRole('heading', { level: 1, name: 'Was Sie tun' }).waitFor();
    const widths = await page.evaluate(() => [
      document.documentElement.scrollWidth,
      document.documentElement.clientWidth,
    ]);
    expectSame('the width of the page and of the screen', widths[0], widths[1]);
    expectSame('the complaints of the page', complaints, []);

    const lost = await visit(open, look, `${address}de/nothing`);
    await lost.page.getByRole('heading', { name: 'does not exist' }).waitFor();
    const plain = await visit(open, look, address, { javaScriptEnabled: false });
    await plain.page.getByText('The third thing you offer').waitFor();
  });
}

async function writeInquiries(
  browser: StarterLaneBrowser,
  address: string,
  alone: string,
): Promise<void> {
  await inEveryBrowser(browser, async (open, look) => {
    const { page, complaints } = await visit(open, look, address);
    const send = page.getByRole('button', { name: 'Send' });
    await send.click();
    const name = page.getByRole('textbox', { name: 'Name' });
    await page.getByText('Write your name').waitFor();
    expectSame(
      'the field in focus after a refusal',
      await name.evaluate((field) => field === document.activeElement),
      true,
    );
    expectSame('a refused field', await name.getAttribute('aria-invalid'), 'true');
    for (const [label, words] of Object.entries(inquiry))
      await page.getByLabel(label).fill(words);
    await send.click();
    await page.getByText('Your message has arrived').waitFor();
    expectSame('the complaints of the page', complaints, []);

    const lonely = await visit(open, look, alone);
    for (const [label, words] of Object.entries(inquiry))
      await lonely.page.getByLabel(label).fill(words);
    await lonely.page.getByRole('button', { name: 'Send' }).click();
    await lonely.page.getByRole('alert').getByText('write by mail').waitFor();
    expectSame(
      'the words after a failure',
      await lonely.page.getByLabel('Message').inputValue(),
      inquiry.Message,
    );
    await lonely.page.getByRole('link', { name: 'hello@example.com' }).waitFor();
  });
}

function siteVisitors(browser: StarterLaneBrowser): SiteVisitors {
  return {
    readFiles: (address) => readFiles(browser, address),
    writeInquiries: (address, alone) => writeInquiries(browser, address, alone),
    message: inquiry.Message,
    sent: looksOf(browser).length,
  };
}

/** The variant `site` of the starter lane. */
export async function runSiteLane(input: {
  /** Where the packed generator is installed. */
  runner: string;
  workspace: string;
  mode: StarterLaneMode;
  browser: StarterLaneBrowser;
  /** The packed StitchKit of this tree, in the mode `head`. */
  stitchkit: string | undefined;
}): Promise<void> {
  const { runner, workspace, mode, browser, stitchkit } = input;
  const install = ['bun', 'x', 'playwright', 'install', ...browserEngines(browser)];
  const { exitCode, output } = await ask(
    install,
    resolve(import.meta.dir, '..'),
    Bun.env,
  );
  if (exitCode !== 0) throw new Error(`The browsers are not installed\n${output}`);
  const { firstPageMs } = await proveSite({
    generator: [join(runner, 'node_modules/.bin/create-stitchkit')],
    workspace,
    visitors: siteVisitors(browser),
    env: Bun.env,
    ...(stitchkit && { stitchkit }),
  });
  console.log(
    `Packed site starter ${mode}/${browser} lane passed; from the command to the open page ${firstPageMs} ms`,
  );
}
