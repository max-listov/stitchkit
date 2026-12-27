import { appIdentity } from '@app/config/app-identity';
import { dehydrate, HydrationBoundary } from '@tanstack/react-query';
import type { Metadata } from 'next';
import { HomePage } from '@/components/home-page';
import { RepositorySummary } from '@/components/repository-summary';
import { localeParam } from '@/i18n/locale-param';
import { publicApiUrl } from '@/lib/api/place';
import { useRepository } from '@/lib/api/queries';
import { createServerRepositoryApi } from '@/lib/api/server-client';
import { getQueryClient } from '@/lib/query-client';
import { createPageMetadata } from '@/lib/seo/metadata';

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
  const locale = localeParam((await params).locale);
  const queryClient = getQueryClient();
  const api = createServerRepositoryApi();
  await queryClient.prefetchQuery({
    queryKey: useRepository.getKey(),
    queryFn: () => api.read(),
  });

  return (
    <HomePage
      description={appIdentity.description[locale]}
      name={appIdentity.name}
      realtimeOrigin={publicApiUrl()}
    >
      <HydrationBoundary state={dehydrate(queryClient)}>
        <RepositorySummary />
      </HydrationBoundary>
    </HomePage>
  );
}
