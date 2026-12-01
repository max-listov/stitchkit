import { appDeclaration } from '@app/config/declaration';
import { dehydrate, HydrationBoundary } from '@tanstack/react-query';
import type { Metadata } from 'next';
import { getTranslations } from 'next-intl/server';
import { catalogueIsOpen } from '@/env';
import { localeParam } from '@/i18n/locale-param';
import { publicRealtimeOrigin } from '@/lib/api/place';
import { useRepository } from '@/lib/api/queries';
import { createServerRepositoryApi } from '@/lib/api/server-client';
import { getQueryClient } from '@/lib/query-client';
import { createPageMetadata } from '@/lib/seo/metadata';
import { StarterPage } from './starter-page';

export const dynamic = 'force-dynamic';

export async function generateMetadata({
  params,
}: {
  params: Promise<{ locale: string }>;
}): Promise<Metadata> {
  const { locale } = await params;
  return await createPageMetadata('home', localeParam(locale));
}

export default async function Page({ params }: { params: Promise<{ locale: string }> }) {
  const { locale } = await params;
  const appLocale = localeParam(locale);
  const queryClient = getQueryClient();
  const api = createServerRepositoryApi();
  const t = await getTranslations('App');
  await queryClient.prefetchQuery({
    queryKey: useRepository.getKey(),
    queryFn: () => api.read(),
  });

  return (
    <HydrationBoundary state={dehydrate(queryClient)}>
      <StarterPage
        applicationName={appDeclaration.identity.name}
        applicationDescription={appDeclaration.identity.description[appLocale]}
        heroTitle={t('heroTitle')}
        catalogueLabel={t('ui')}
        catalogueOpen={catalogueIsOpen()}
        locale={appLocale}
        realtimeOrigin={publicRealtimeOrigin()}
      />
    </HydrationBoundary>
  );
}
