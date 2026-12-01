import { notFound } from 'next/navigation';
import { type AppLocale, LocaleSchema } from './locales';

/**
 * The `[locale]` segment as a supported locale. The segment matches any first
 * path part, so a value that is not one of ours is a page that does not exist —
 * the same 404 from the layout, a page, its metadata and the request config.
 */
export function localeParam(value: string | undefined): AppLocale {
  const parsed = LocaleSchema.safeParse(value);
  if (!parsed.success) notFound();
  return parsed.data;
}
