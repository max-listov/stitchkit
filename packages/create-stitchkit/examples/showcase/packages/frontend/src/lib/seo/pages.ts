import { appIdentity } from '@app/config/app-identity';
import { z } from 'zod';
import type { AppLocale } from '@/i18n/locales';

export const SITE_NAME = appIdentity.name;
export const StoryIdSchema = z.enum(['components', 'themes', 'blocks']);
export type StoryId = z.infer<typeof StoryIdSchema>;

export const SeoPageIdSchema = z.enum(['home', ...StoryIdSchema.options]);
export type SeoPageId = z.infer<typeof SeoPageIdSchema>;

interface SeoCopy {
  title: string;
  description: string;
}

interface SeoPageDefinition {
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
  components: {
    path: '/ui/components',
    copy: {
      en: {
        title: 'UI components',
        description: `Explore accessible actions, forms, feedback, overlays, data displays and motion components included in ${SITE_NAME}.`,
      },
      de: {
        title: 'UI-Komponenten',
        description: `Entdecke zugängliche Aktionen, Formulare, Rückmeldungen, Overlays, Datenansichten und Animationen in ${SITE_NAME}.`,
      },
    },
  },
  themes: {
    path: '/ui/themes',
    copy: {
      en: {
        title: 'Theme system',
        description:
          'Global, system, server-readable, forced and scoped themes with configurable View Transition effects.',
      },
      de: {
        title: 'Themensystem',
        description:
          'Globale, systemweite, serverlesbare, erzwungene und begrenzte Themes mit konfigurierbaren View-Transition-Effekten.',
      },
    },
  },
  blocks: {
    path: '/ui/blocks',
    copy: {
      en: {
        title: 'Reusable UI blocks',
        description:
          'Production-shaped landing, application shell, account and checkout blocks composed from the starter components.',
      },
      de: {
        title: 'Wiederverwendbare UI-Blöcke',
        description:
          'Produktionsnahe Landingpage-, App-Shell-, Konto- und Checkout-Blöcke, zusammengesetzt aus den Starter-Komponenten.',
      },
    },
  },
};

export const publicPageIds = SeoPageIdSchema.options;
export const storyIds = StoryIdSchema.options;

export function isStoryId(value: string): value is StoryId {
  return StoryIdSchema.safeParse(value).success;
}

export function getSeoPage(pageId: SeoPageId, locale: AppLocale) {
  const page = seoPages[pageId];
  return { ...page, ...page.copy[locale] };
}

export function localizedPagePath(pageId: SeoPageId, locale: AppLocale): string {
  return `/${locale}${seoPages[pageId].path}`;
}
