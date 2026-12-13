import { headers } from 'next/headers';
import { notFound } from 'next/navigation';
import { cache } from 'react';
import { ApiError, createClient } from 'stitchkit/http';
import { catalog } from '../../../../catalog';

export const dynamic = 'force-dynamic';
type Route = { params: Promise<{ locale: string; id: string }> };

// Primitive arguments let metadata and the page share a read in exactly this render.
const read = cache(async (locale: string, id: string) => {
  const end = performance.now() + (id === 'slow' ? 500 : 5000);
  const incoming = await headers();
  if (locale !== 'en' && locale !== 'fr') notFound();
  const baseUrl = process.env.CATALOG_ORIGIN;
  const traceparent = incoming.get('traceparent');
  const reader = incoming.get('x-reader');
  if (!baseUrl || !traceparent || !reader) throw new Error('Missing fixture context');
  const api = createClient(catalog, {
    baseUrl,
    headers: { traceparent, 'x-reader': reader },
    retry: { limit: 0 },
  });
  const timeout = Math.floor(end - performance.now() - 50);
  if (timeout <= 0) return { state: 'timeout' } as const;
  try {
    const item = await api.read.withOptions(
      { locale, id },
      {
        timeout,
        propagateDeadline: true,
      },
    );
    return { state: 'found', item } as const;
  } catch (error) {
    switch (api.read.refusal(error)?.code) {
      case 'ITEM_MISSING':
        return notFound();
      case 'OVERLOADED':
        return { state: 'busy' } as const;
      case 'SOURCE_FAILED':
        return { state: 'unavailable' } as const;
      default:
        if (error instanceof ApiError && error.code === 'REQUEST_TIMEOUT')
          return { state: 'timeout' } as const;
        throw error;
    }
  }
});

export async function generateMetadata({ params }: Route) {
  const { locale, id } = await params;
  const result = await read(locale, id);
  return {
    title:
      result.state === 'found'
        ? [result.item.locale, result.item.id, result.item.reader].join('-')
        : result.state,
  };
}

export default async function Page({ params }: Route) {
  const { locale, id } = await params;
  const result = await read(locale, id);
  if (result.state !== 'found') return <main data-state={result.state} />;
  const { item } = result;
  return (
    <main
      data-state='found'
      data-id={item.id}
      data-locale={item.locale}
      data-reader={item.reader}
      data-trace={item.trace}
    />
  );
}
