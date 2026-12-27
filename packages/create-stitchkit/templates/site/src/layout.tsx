import type { ReactNode } from 'react';
import { siteName, words } from './content/content';
import { languages, type PageName, type PageProps, pathOf } from './pages';

/** What stands around every page. */
export function Layout(props: PageProps & { page: PageName; children: ReactNode }) {
  const { language, page, children } = props;
  const privacy = props.words.pages.privacy.title;
  return (
    <div className='mx-auto flex min-h-dvh max-w-5xl flex-col px-5 sm:px-8'>
      <header className='flex flex-wrap items-center justify-between gap-x-6 gap-y-2 py-6'>
        <a className='font-semibold' href={props.link('home')}>
          {siteName}
        </a>
        <nav aria-label={props.words.languages} className='flex gap-4 text-sm'>
          {languages.map((name) => (
            <a
              aria-current={name === language ? 'true' : undefined}
              className='link aria-[current]:font-semibold aria-[current]:no-underline'
              href={pathOf(name, page === 'notFound' ? 'home' : page)}
              hrefLang={name}
              key={name}
              lang={name}
            >
              {words[name].language}
            </a>
          ))}
        </nav>
      </header>
      <main className='flex-1 py-10 sm:py-16'>{children}</main>
      <footer className='border-line border-t py-6 text-muted text-sm'>
        <a className='link' href={props.link('privacy')}>
          {privacy}
        </a>
      </footer>
    </div>
  );
}
