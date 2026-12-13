import { cacheHeaders, conditionalResponse } from 'stitchkit/http';

function respond(request: Request) {
  const language = request.headers.get('accept-language') === 'fr' ? 'fr' : 'en';
  const unavailable = request.headers.has('x-unavailable');
  const denied = request.headers.has('x-denied');
  const response =
    unavailable || denied
      ? new Response(null, {
          status: denied ? 403 : 503,
          headers: { 'Retry-After': '300', ...cacheHeaders({ scope: 'no-store' }) },
        })
      : new Response(`<catalog lang="${language}"/>`, {
          headers: {
            'Content-Type': 'application/xml',
            Vary: 'Accept-Language',
            ETag: `"${language}-1"`,
            ...cacheHeaders({
              scope: 'public',
              maxAge: 0,
              sMaxAge: 300,
              mustRevalidate: true,
            }),
          },
        });
  return conditionalResponse(request, response);
}
export function GET(request: Request) {
  return respond(request);
}
export function HEAD(request: Request) {
  return respond(request);
}
