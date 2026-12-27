'use client';

import { ownerContract } from '@app/shared';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useTranslations } from 'next-intl';
import type { ReactNode } from 'react';
import { createClient } from 'stitchkit';
import { LanguageSwitcher, ThemeToggle } from '@/components/system-controls';
import { Button, Spinner } from '@/components/ui';
import { SignInForm } from './sign-in-form';

const ownerApi = createClient(ownerContract, { baseUrl: '/api' });
const SESSION = ['owner', 'session'];

/** The page of the owner. What it holds is asked for only after the sign-in. */
export function OwnerPage({ children }: { children?: ReactNode }) {
  const t = useTranslations('Owner');
  const queries = useQueryClient();
  const session = useQuery({ queryKey: SESSION, queryFn: () => ownerApi.session() });
  const state = session.data?.state;

  async function signOut(): Promise<void> {
    const next = await ownerApi.signOut();
    // Nothing the owner has seen stays behind in this browser.
    queries.clear();
    queries.setQueryData(SESSION, next);
  }

  return (
    <div className='mx-auto flex min-h-svh w-full max-w-5xl flex-col px-5 lg:px-8'>
      <header className='flex h-16 shrink-0 items-center justify-between gap-4'>
        <h1 className='truncate font-medium'>{t('title')}</h1>
        <div className='flex items-center gap-2'>
          <LanguageSwitcher />
          <ThemeToggle />
          {state === 'signed-in' ? (
            <Button onClick={signOut} size='sm' variant='outline'>
              {t('signOut')}
            </Button>
          ) : null}
        </div>
      </header>
      <main className='flex flex-1 flex-col gap-6 py-8'>
        {session.isError ? (
          <div className='grid justify-items-start gap-4' role='alert'>
            <p>{t('noAnswer')}</p>
            <Button onClick={() => session.refetch()}>{t('again')}</Button>
          </div>
        ) : null}
        {session.isPending ? <Spinner /> : null}
        {state === 'no-password' ? (
          <div className='grid gap-3'>
            <p>{t('noPassword')}</p>
            <code className='rounded-lg bg-muted px-4 py-3'>bun run owner:password</code>
          </div>
        ) : null}
        {state === 'signed-out' ? (
          <SignInForm onChange={(next) => queries.setQueryData(SESSION, next)} />
        ) : null}
        {state === 'signed-in' ? children : null}
      </main>
    </div>
  );
}
