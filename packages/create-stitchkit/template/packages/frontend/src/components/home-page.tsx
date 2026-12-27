import type { ReactNode } from 'react';
import { BrandMark } from '@/components/brand-mark';
import { LanguageSwitcher, ThemeToggle } from '@/components/system-controls';
import { LiveStatus } from '@/features/system/live-status';

/** The first screen: the name and the description of `project.json`, and room for the product. */
export function HomePage({
  name,
  description,
  realtimeOrigin,
  children,
}: {
  name: string;
  description: string;
  realtimeOrigin?: string;
  children?: ReactNode;
}) {
  return (
    <div className='mx-auto flex min-h-svh w-full max-w-5xl flex-col px-5 lg:px-8'>
      <header className='flex h-16 shrink-0 items-center justify-between gap-4'>
        <div className='flex min-w-0 items-center gap-2 font-medium'>
          <BrandMark priority />
          <span className='truncate'>{name}</span>
        </div>
        <div className='flex items-center gap-2'>
          <LanguageSwitcher />
          <ThemeToggle />
        </div>
      </header>
      <main className='flex flex-1 flex-col items-start justify-center gap-6 py-12'>
        <h1 className='max-w-full break-words font-display text-4xl font-medium tracking-tight sm:text-6xl'>
          {name}
        </h1>
        <p className='max-w-2xl text-base leading-7 text-muted-foreground sm:text-lg'>
          {description}
        </p>
        {children}
        <LiveStatus realtimeOrigin={realtimeOrigin} />
      </main>
    </div>
  );
}
