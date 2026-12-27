import type { Metadata } from 'next';
import { getTranslations } from 'next-intl/server';
import { OwnerPage } from '@/features/owner/owner-page';

export async function generateMetadata(): Promise<Metadata> {
  const t = await getTranslations('Owner');
  return { title: t('title'), robots: { index: false, follow: false } };
}

export default function Page() {
  return (
    <OwnerPage>
      {/* What the owner works with. It is on the page only after the sign-in. */}
    </OwnerPage>
  );
}
