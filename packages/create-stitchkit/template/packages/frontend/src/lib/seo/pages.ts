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
  eyebrow: string;
}

interface SeoPageDefinition {
  path: string;
  copy: Record<AppLocale, SeoCopy>;
}

const seoPages: Record<SeoPageId, SeoPageDefinition> = {
  home: {
    path: '',
    copy: {
      en: {
        title: 'Production-ready full-stack starter',
        description:
          'Build typed production applications with StitchKit, Next.js, Bun, PostgreSQL, realtime cache updates and contract-driven tools.',
        eyebrow: 'One contract. Every surface.',
      },
      de: {
        title: 'Produktionsreifer Full-Stack-Starter',
        description:
          'Entwickle typisierte Produktionsanwendungen mit StitchKit, Next.js, Bun, PostgreSQL, Realtime-Cache und vertragsgesteuerten Tools.',
        eyebrow: 'Ein Vertrag. Jede Oberfläche.',
      },
    },
  },
  components: {
    path: '/ui/components',
    copy: {
      en: {
        title: 'UI components',
        description: `Explore accessible actions, forms, feedback, overlays, data displays and motion components included in ${SITE_NAME}.`,
        eyebrow: 'UI system',
      },
      de: {
        title: 'UI-Komponenten',
        description: `Entdecke zugängliche Aktionen, Formulare, Rückmeldungen, Overlays, Datenansichten und Animationen in ${SITE_NAME}.`,
        eyebrow: 'UI-System',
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
        eyebrow: 'UI system',
      },
      de: {
        title: 'Themensystem',
        description:
          'Globale, systemweite, serverlesbare, erzwungene und begrenzte Themes mit konfigurierbaren View-Transition-Effekten.',
        eyebrow: 'UI-System',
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
        eyebrow: 'UI system',
      },
      de: {
        title: 'Wiederverwendbare UI-Blöcke',
        description:
          'Produktionsnahe Landingpage-, App-Shell-, Konto- und Checkout-Blöcke, zusammengesetzt aus den Starter-Komponenten.',
        eyebrow: 'UI-System',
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
