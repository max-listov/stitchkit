import { apiPublicUrl } from '@app/config/addresses';
import { appIdentity } from '@app/config/app-identity';
import type { Metadata } from 'next';
import { HomePage } from '@/components/home-page';
import { env } from '@/env';
import { localeParam } from '@/i18n/locale-param';
import { createPageMetadata } from '@/lib/seo/metadata';

// Rendered per request: the address of the socket belongs to the place, not the build.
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
  return (
    <HomePage
      description={appIdentity.description[locale]}
      name={appIdentity.name}
      realtimeOrigin={apiPublicUrl(env)}
    />
  );
}
