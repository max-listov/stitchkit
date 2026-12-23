import * as rootParams from 'next/root-params';
import { getRequestConfig } from 'next-intl/server';
import { loadOnDemand } from '@/lib/utils/load-on-demand';
import { localeParam } from './locale-param';

/**
 * The locale of a request is the `[locale]` root param; a locale passed
 * explicitly, as in `getTranslations({ locale })`, takes its place.
 */
export default getRequestConfig(async ({ locale: explicit }) => {
  const locale = localeParam(explicit ?? (await rootParams.locale()));
  // load-on-demand: a request needs the texts of one language, not of all.
  const texts = await loadOnDemand(() => import(`../../messages/${locale}.json`));
  return { locale, messages: texts.default };
});
