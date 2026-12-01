import * as rootParams from 'next/root-params';
import { getRequestConfig } from 'next-intl/server';
import { localeParam } from './locale-param';

/**
 * The locale of a request is the `[locale]` root param; a locale passed
 * explicitly, as in `getTranslations({ locale })`, takes its place.
 */
export default getRequestConfig(async ({ locale: explicit }) => {
  const locale = localeParam(explicit ?? (await rootParams.locale()));
  return { locale, messages: (await import(`../../messages/${locale}.json`)).default };
});
