import { renderToStaticMarkup, renderToString } from 'react-dom/server';
import { type Language, site, siteName, words } from './content/content';
import { Layout } from './layout';
import {
  languages,
  type PageName,
  pageNames,
  pages,
  pathOf,
  placeOf,
  propsOf,
} from './pages';

const absolute = (path: string) => new URL(path, site.address).href;

/** What a search engine and a messenger read about a page. */
function Head({ language, page }: { language: Language; page: PageName }) {
  const { title, description } = words[language].pages[page];
  const fullTitle = page === 'home' ? `${siteName}: ${title}` : `${title} · ${siteName}`;
  if (page === 'notFound')
    return (
      <>
        <title>{fullTitle}</title>
        <meta content='noindex' name='robots' />
      </>
    );
  const address = absolute(pathOf(language, page));
  return (
    <>
      <title>{fullTitle}</title>
      <meta content={description} name='description' />
      <link href={address} rel='canonical' />
      {languages.map((name) => (
        <link
          href={absolute(pathOf(name, page))}
          hrefLang={name}
          key={name}
          rel='alternate'
        />
      ))}
      <meta content='website' property='og:type' />
      <meta content={siteName} property='og:site_name' />
      <meta content={fullTitle} property='og:title' />
      <meta content={description} property='og:description' />
      <meta content={address} property='og:url' />
      <meta content={language} property='og:locale' />
      <meta content={absolute('/card.png')} property='og:image' />
      <meta content='summary_large_image' name='twitter:card' />
    </>
  );
}

/** The page at an address, as text. */
export function render(path: string) {
  const { language, page } = placeOf(path);
  const { Page } = pages[page];
  const props = propsOf(language);
  return {
    language,
    status: page === 'notFound' ? 404 : 200,
    head: renderToStaticMarkup(<Head language={language} page={page} />),
    body: renderToString(
      <Layout {...props} page={page}>
        <Page {...props} />
      </Layout>,
    ),
  };
}

const paths = languages.flatMap((language) =>
  pageNames.filter((page) => page !== 'notFound').map((page) => pathOf(language, page)),
);

/** The files a build adds: every page, and what a search engine asks for. */
export const files: Record<string, { page: string } | { text: string }> = {
  ...Object.fromEntries(paths.map((path) => [`${path}index.html`, { page: path }])),
  '404.html': { page: '/404.html' },
  'sitemap.xml': {
    text: `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${paths.map((path) => `  <url><loc>${absolute(path)}</loc></url>`).join('\n')}
</urlset>
`,
  },
  'robots.txt': {
    text: `User-agent: *\nAllow: /\nSitemap: ${absolute('/sitemap.xml')}\n`,
  },
};
