import { appIdentity } from '@app/config/app-identity';
import { z } from 'zod';
import type { AppLocale } from '@/i18n/locales';

export const SITE_NAME = appIdentity.name;

/** Every page a search engine may list. A new page needs its name here and its words below. */
export const SeoPageIdSchema = z.enum([
  'home', // the page at `/en`
]);
export type SeoPageId = z.infer<typeof SeoPageIdSchema>;

interface SeoCopy {
  title: string;
  description: string;
}

interface SeoPageDefinition {
  /** The address after the language: `''` is `/en`, `/prices` is `/en/prices`. */
  path: string;
  copy: Record<AppLocale, SeoCopy>;
}

const seoPages: Record<SeoPageId, SeoPageDefinition> = {
  home: {
    path: '',
    copy: {
      en: { title: SITE_NAME, description: appIdentity.description.en },
      de: { title: SITE_NAME, description: appIdentity.description.de },
    },
  },
};

export const publicPageIds = SeoPageIdSchema.options;

export function getSeoPage(pageId: SeoPageId, locale: AppLocale) {
  const page = seoPages[pageId];
  return { ...page, ...page.copy[locale] };
}

export function localizedPagePath(pageId: SeoPageId, locale: AppLocale): string {
  return `/${locale}${seoPages[pageId].path}`;
}
