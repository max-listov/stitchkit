import { cache } from 'react';
import { browserGcTime, createQueryClientFactory } from 'stitchkit/react';

export const dynamic = 'force-dynamic';

const clientFor = (control: boolean) =>
  createQueryClientFactory({
    serverCache: cache,
    queryClient: {
      defaultOptions: {
        queries: { gcTime: control ? 60137 : browserGcTime(60137), staleTime: 1000 },
      },
    },
  });
const standard = clientFor(false);
const control = clientFor(true);

export default async function Page({ params }: { params: Promise<{ key: string }> }) {
  const { key } = await params;
  const get = key.startsWith('control') ? control : standard;
  const client = get();
  if (client.getQueryData(['owner']) !== undefined)
    throw new Error('Unexpected shared server client');
  client.setQueryData(['owner'], key);
  await client.fetchQuery({
    queryKey: ['request'],
    queryFn: async () => key,
    gcTime: key.startsWith('control') ? 300113 : browserGcTime(300113),
  });
  return (
    <main
      data-owner={get().getQueryData<string>(['owner'])}
      data-local={String(client === get())}
      data-result={get().getQueryData<string>(['request'])}
    />
  );
}
