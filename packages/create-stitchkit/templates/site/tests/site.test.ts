import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { offers, priceIn, site, siteName, words } from '../src/content/content';
import { languages, pageNames, pathOf } from '../src/pages';

/** The site as visitors get it: built, and read as files without a browser. */
let output: string;
beforeAll(async () => {
  output = await mkdtemp(join(tmpdir(), 'site-'));
  const build = Bun.spawn(
    ['bun', 'x', 'vite', 'build', '--outDir', output, '--emptyOutDir'],
    {
      cwd: resolve(import.meta.dir, '..'),
      env: { ...Bun.env, NODE_ENV: 'production' },
      stdout: 'ignore',
      stderr: 'inherit',
    },
  );
  if ((await build.exited) !== 0) throw new Error('The site is not built');
}, 60_000);
afterAll(() => rm(output, { recursive: true, force: true }));

const places = languages.flatMap((language) =>
  pageNames
    .filter((page) => page !== 'notFound')
    .map((page) => ({ language, page, path: pathOf(language, page) })),
);
const read = (path: string) => readFile(join(output, path), 'utf8');

/** What a person reads on the page, without its code. */
async function textOf(html: string): Promise<string> {
  let text = '';
  const reader = new HTMLRewriter()
    .on('script, style', { element: (element) => void element.remove() })
    .on('body *', {
      text(chunk) {
        text += chunk.text;
      },
    });
  await reader.transform(new Response(html)).text();
  return text
    .replaceAll('&#x27;', "'")
    .replaceAll('&quot;', '"')
    .replaceAll('&amp;', '&');
}

/** Every string under a value. */
function stringsOf(value: unknown): string[] {
  if (typeof value === 'string') return [value];
  return typeof value === 'object' && value !== null
    ? Object.values(value).flatMap(stringsOf)
    : [];
}

describe('every page', () => {
  for (const { language, page, path } of places) {
    test(`${path} has all its words without JavaScript`, async () => {
      const text = await textOf(await read(`${path}index.html`));
      const said =
        page === 'home'
          ? [
              ...stringsOf(words[language].home),
              ...offers.flatMap((offer) => [
                offer.name[language],
                offer.text[language],
                priceIn(language, offer.price),
              ]),
              site.email,
              site.phone,
            ]
          : stringsOf(words[language].privacy);
      for (const part of [words[language].pages[page].title, siteName, ...said])
        expect(text).toContain(part);
    });

    test(`${path} says what it is to a search engine and a messenger`, async () => {
      const html = await read(`${path}index.html`);
      const address = new URL(path, site.address).href;
      expect(html).toContain(`<html lang="${language}">`);
      expect(html).toContain(`<link href="${address}" rel="canonical"/>`);
      expect(html).toContain('property="og:image"');
      for (const other of languages) expect(html).toContain(`hrefLang="${other}"`);
      expect(await read('sitemap.xml')).toContain(`<loc>${address}</loc>`);
    });
  }
});

test('every link and picture of the site leads to a file', async () => {
  const missing: string[] = [];
  for (const file of [...places.map(({ path }) => `${path}index.html`), '404.html']) {
    const html = await read(file);
    for (const [, target = ''] of html.matchAll(/(?:href|src)="(\/[^"#?]*)/g)) {
      const wanted = target.endsWith('/') ? `${target}index.html` : target;
      if (!existsSync(join(output, wanted))) missing.push(`${file}: ${target}`);
    }
  }
  expect(missing).toEqual([]);
  // The picture of a link in a messenger has the whole address, so it is not among them.
  expect(existsSync(join(output, 'card.png'))).toBe(true);
});

test('an unknown address has a page of its own', async () => {
  const html = await read('404.html');
  const [first = 'en'] = languages;
  expect(await textOf(html)).toContain(words[first].pages.notFound.title);
  expect(html).toContain('noindex');
});
