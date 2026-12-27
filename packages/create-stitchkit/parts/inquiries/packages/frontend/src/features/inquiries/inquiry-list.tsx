'use client';

import { type Inquiry, inquiriesContract, type NoticeState } from '@app/shared';
import { useInfiniteQuery } from '@tanstack/react-query';
import { useLocale, useTranslations } from 'next-intl';
import type { ComponentProps } from 'react';
import { createClient } from 'stitchkit';
import {
  Badge,
  Button,
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  Spinner,
} from '@/components/ui';

const inquiriesApi = createClient(inquiriesContract, { baseUrl: '/api' });

const TONES: Record<NoticeState, ComponentProps<typeof Badge>['variant']> = {
  none: 'default',
  waiting: 'default',
  failing: 'destructive',
  sent: 'success',
};

/** What the visitors wrote, for the page of the owner. */
export function InquiryList() {
  const t = useTranslations('Inquiries');
  const list = useInfiniteQuery({
    queryKey: ['inquiries'],
    queryFn: ({ pageParam }) => inquiriesApi.list({ offset: pageParam }),
    initialPageParam: 0,
    // The owner comes back to this page to see what is new.
    refetchOnWindowFocus: 'always',
    getNextPageParam: ({ total }, pages) => {
      const shown = pages.reduce((sum, page) => sum + page.items.length, 0);
      return shown < total ? shown : undefined;
    },
  });
  const inquiries = list.data?.pages.flatMap((page) => page.items);

  return (
    <section aria-labelledby='inquiries' className='grid gap-4'>
      <h2 className='text-xl font-medium' id='inquiries'>
        {t('list')}
        {list.data ? ` · ${list.data.pages[0]?.total ?? 0}` : null}
      </h2>
      {list.isPending ? <Spinner /> : null}
      {list.isError ? (
        <div className='grid justify-items-start gap-3' role='alert'>
          <p>{t('listFailed')}</p>
          <Button onClick={() => list.refetch()}>{t('again')}</Button>
        </div>
      ) : null}
      {inquiries?.length === 0 ? (
        <p className='text-muted-foreground'>{t('empty')}</p>
      ) : null}
      {inquiries?.map((inquiry) => (
        <InquiryCard inquiry={inquiry} key={inquiry.id} />
      ))}
      {list.hasNextPage ? (
        <Button
          aria-disabled={list.isFetchingNextPage}
          className='justify-self-start'
          onClick={() => list.fetchNextPage()}
        >
          {t('more')}
        </Button>
      ) : null}
    </section>
  );
}

function InquiryCard({ inquiry }: { inquiry: Inquiry }) {
  const t = useTranslations('Inquiries');
  const locale = useLocale();
  const { name, contact, message, createdAt, notice, noticeError } = inquiry;
  return (
    <Card>
      <CardHeader>
        <CardTitle className='break-words'>{name}</CardTitle>
        <p className='break-words text-muted-foreground text-sm'>
          {contact}
          {' · '}
          <time dateTime={createdAt}>
            {/* In the time zone of the owner's browser, not of the server. */}
            {new Date(createdAt).toLocaleString(locale, {
              dateStyle: 'medium',
              timeStyle: 'short',
            })}
          </time>
        </p>
      </CardHeader>
      <CardContent className='grid gap-3'>
        <p className='whitespace-pre-wrap break-words'>{message}</p>
        <div className='flex flex-wrap items-center gap-2 text-sm'>
          <Badge variant={TONES[notice]}>{t(`notice.${notice}`)}</Badge>
          {noticeError ? (
            <span className='break-words text-destructive'>{noticeError}</span>
          ) : null}
        </div>
      </CardContent>
    </Card>
  );
}
