'use client';

import { type SystemStatus, SystemStatusSchema, systemContract } from '@app/shared';
import { useTranslations } from 'next-intl';
import { useEffect, useState } from 'react';
import { Badge } from '@/components/ui';
import { type LiveProblem, subscribe, watchClient } from '@/lib/live';

let client: ReturnType<typeof watchClient<typeof systemContract.endpoints>> | undefined;

/** Whether the server answers now, pushed by the server: nothing here asks twice. */
export function LiveStatus({ realtimeOrigin }: { realtimeOrigin?: string }) {
  const t = useTranslations('Status');
  const [status, setStatus] = useState<SystemStatus>();
  const [problem, setProblem] = useState<LiveProblem>();

  useEffect(() => {
    client ??= watchClient(systemContract, realtimeOrigin);
    return subscribe(client.status(), SystemStatusSchema, setStatus, setProblem);
  }, [realtimeOrigin]);

  return (
    <div role='status'>
      {problem ? (
        <Badge title={problem} variant='destructive'>
          {t('offline')}
        </Badge>
      ) : status?.status === 'ok' ? (
        <Badge variant='success'>{t('ok')}</Badge>
      ) : (
        <Badge>{t(status ? 'stopping' : 'connecting')}</Badge>
      )}
    </div>
  );
}
