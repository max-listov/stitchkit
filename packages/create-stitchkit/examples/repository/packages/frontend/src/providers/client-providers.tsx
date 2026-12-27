'use client';

import { TooltipProvider } from '@radix-ui/react-tooltip';
import type { ReactNode } from 'react';
import { Toaster } from '@/components/ui/toaster';
import { setApiPublicUrl } from '@/lib/api/cross-origin';
import { ReactQueryProvider } from './react-query';
import { RealtimeProvider } from './realtime';

export function ClientProviders({
  apiPublicUrl,
  children,
}: {
  apiPublicUrl: string | undefined;
  children: ReactNode;
}) {
  // Recorded before any child renders, so the realtime socket can be built
  // lazily on first use. Idempotent: the same value every render. `undefined`
  // means this deployment serves both roles on one origin.
  setApiPublicUrl(apiPublicUrl);

  return (
    <ReactQueryProvider>
      <RealtimeProvider>
        <TooltipProvider delayDuration={250}>{children}</TooltipProvider>
      </RealtimeProvider>
      <Toaster />
    </ReactQueryProvider>
  );
}
