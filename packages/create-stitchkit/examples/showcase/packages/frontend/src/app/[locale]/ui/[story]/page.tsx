import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { getTranslations } from 'next-intl/server';
import { localeParam } from '@/i18n/locale-param';
import { createPageMetadata } from '@/lib/seo/metadata';
import { getSeoPage } from '@/lib/seo/pages';
import { isStoryId, StoryHeader, StoryPage, storyIds } from '../_catalogue';

export function generateStaticParams() {
  return storyIds.map((story) => ({ story }));
}

export async function generateMetadata({
  params,
}: {
  params: Promise<{ locale: string; story: string }>;
}): Promise<Metadata> {
  const { locale, story } = await params;
  if (!isStoryId(story)) notFound();
  return await createPageMetadata(story, localeParam(locale));
}

export default async function UiStoryPage({
  params,
}: {
  params: Promise<{ locale: string; story: string }>;
}) {
  const { locale, story } = await params;
  if (!isStoryId(story)) notFound();
  const t = await getTranslations('App');
  const metadata = getSeoPage(story, localeParam(locale));
  return (
    <>
      <StoryHeader
        title={metadata.title}
        description={metadata.description}
        eyebrow={t('ui')}
      />
      <StoryPage story={story} />
    </>
  );
}
