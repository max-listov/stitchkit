import { identity } from '../../project.json';
import offersOfSite from './offers.json';
import site from './site.json';
import de from './words/de.json';
import en from './words/en.json';

/**
 * Everything the site says, apart from how it looks. The type of the first language is the
 * type of all of them: `bun run check` names a word that a language misses.
 */
export type Words = typeof en;

/** The first language opens at `/`, another one at `/<language>/`. */
export const words = { en, de } satisfies Record<string, Words>;
export type Language = keyof typeof words;

export interface Offer {
  photo: string;
  price: number;
  name: Record<Language, string>;
  text: Record<Language, string>;
}
export const offers: Offer[] = offersOfSite;

export { site };
/** The name of the site is the name of the project, in `project.json`. */
export const siteName = identity.name;

export function priceIn(language: Language, price: number): string {
  return new Intl.NumberFormat(language, {
    style: 'currency',
    currency: site.currency,
    trailingZeroDisplay: 'stripIfInteger',
  }).format(price);
}
