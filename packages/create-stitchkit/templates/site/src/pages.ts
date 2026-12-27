import type { ComponentType } from 'react';
import { type Language, type Words, words } from './content/content';
import { Home } from './pages/home';
import { NotFound } from './pages/not-found';
import { Privacy } from './pages/privacy';

export type PageName = keyof Words['pages'];

/** What every page is given. */
export interface PageProps {
  language: Language;
  words: Words;
  /** The address of a page in the language of this one. */
  link(page: PageName): string;
}

interface PageEntry {
  /** What stands in the address after the language; `404.html` is where file servers look. */
  path: string;
  Page: ComponentType<PageProps>;
}

/** The pages of the site. A new one needs a line here and its words in every language. */
export const pages: Record<PageName, PageEntry> = {
  home: { path: '', Page: Home },
  privacy: { path: 'privacy/', Page: Privacy },
  notFound: { path: '404.html', Page: NotFound },
};

function namesOf<Name extends string>(record: Record<Name, unknown>): Name[] {
  return Object.keys(record).filter((name): name is Name => name in record);
}
export const pageNames = namesOf(pages);
export const languages = namesOf(words);
const [firstLanguage = 'en'] = languages;

export function pathOf(language: Language, page: PageName): string {
  const start = language === firstLanguage ? '/' : `/${language}/`;
  return `${start}${pages[page].path}`;
}

export function propsOf(language: Language): PageProps {
  return { language, words: words[language], link: (page) => pathOf(language, page) };
}

/** What stands at an address. An unknown one is the page that says so. */
export function placeOf(path: string): { language: Language; page: PageName } {
  const wanted = path.endsWith('/') || path.endsWith('.html') ? path : `${path}/`;
  for (const language of languages)
    for (const page of pageNames)
      if (pathOf(language, page) === wanted) return { language, page };
  const language = languages.find((name) => path.startsWith(`/${name}/`));
  return { language: language ?? firstLanguage, page: 'notFound' };
}
