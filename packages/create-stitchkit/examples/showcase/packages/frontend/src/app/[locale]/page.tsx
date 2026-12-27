import { apiPublicUrl } from '@app/config/addresses';
import { appIdentity } from '@app/config/app-identity';
import type { Metadata } from 'next';
import { getTranslations } from 'next-intl/server';
import { HomePage } from '@/components/home-page';
import { buttonVariants } from '@/components/ui';
import { env } from '@/env';
import { BoardPanel } from '@/features/board/board-panel';
import { localeParam } from '@/i18n/locale-param';
import { Link } from '@/i18n/navigation';
import { catalogueIsOpen } from '@/lib/catalogue-access';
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
  const t = await getTranslations('App');
  const realtimeOrigin = apiPublicUrl(env);
  return (
    <HomePage
      description={appIdentity.description[locale]}
      name={appIdentity.name}
      realtimeOrigin={realtimeOrigin}
    >
      <div className='w-full max-w-xl'>
        <BoardPanel realtimeOrigin={realtimeOrigin} />
      </div>
      {catalogueIsOpen() ? (
        <Link className={buttonVariants({ variant: 'outline' })} href='/ui'>
          {t('ui')}
        </Link>
      ) : null}
    </HomePage>
  );
}
