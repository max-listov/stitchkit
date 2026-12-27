import type { Metadata } from 'next';
import { getTranslations } from 'next-intl/server';
import { LanguageSwitcher, ThemeToggle } from '@/components/system-controls';
import { InquiryForm } from '@/features/inquiries/inquiry-form';
import { localeParam } from '@/i18n/locale-param';
import { Link } from '@/i18n/navigation';
import { createPageMetadata } from '@/lib/seo/metadata';
import { SITE_NAME } from '@/lib/seo/pages';

export async function generateMetadata({
  params,
}: {
  params: Promise<{ locale: string }>;
}): Promise<Metadata> {
  const { locale } = await params;
  return await createPageMetadata('contact', localeParam(locale));
}

export default async function Page() {
  const t = await getTranslations('Inquiries');
  return (
    <div className='mx-auto flex min-h-svh w-full max-w-5xl flex-col px-5 lg:px-8'>
      <header className='flex h-16 shrink-0 items-center justify-between gap-4'>
        <Link className='truncate font-medium' href='/'>
          {SITE_NAME}
        </Link>
        <div className='flex items-center gap-2'>
          <LanguageSwitcher />
          <ThemeToggle />
        </div>
      </header>
      <main className='grid flex-1 content-center gap-6 py-12'>
        <h1 className='font-display text-4xl font-medium tracking-tight'>{t('title')}</h1>
        <p className='text-muted-foreground'>{t('lead')}</p>
        <InquiryForm />
      </main>
    </div>
  );
}
