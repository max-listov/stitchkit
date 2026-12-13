import { readCookie } from 'stitchkit/http';

export async function GET(request: Request) {
  const token = readCookie(request.headers.get('cookie'), 'sid', {
    raw: true,
    duplicates: 'reject',
  });
  if (!token) return new Response(null, { status: 401 });
  const origin = process.env.PREVIEW_ORIGIN;
  if (!origin) throw new Error('Missing local preview server');
  return fetch(`${origin}/preview`, {
    headers: { cookie: `sid=${token}` },
    cache: 'no-store',
    signal: AbortSignal.timeout(3000),
  });
}
