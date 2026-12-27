import { redirect } from 'next/navigation';
import { localeParam } from '@/i18n/locale-param';

export default async function UiCataloguePage({
  params,
}: {
  params: Promise<{ locale: string }>;
}) {
  const { locale } = await params;
  redirect(`/${localeParam(locale)}/ui/components`);
}
