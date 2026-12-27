import { stat } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { isWithinDir, serveFile } from 'stitchkit/server';

async function isFile(path: string): Promise<boolean> {
  return (await stat(path).catch(() => undefined))?.isFile() ?? false;
}

/** The built site, the way every web server gives out a folder. */
export function pagesOf(folder: string) {
  return async (request: Request): Promise<Response> => {
    const { pathname, search } = new URL(request.url);
    const path = decodeURIComponent(pathname);
    const file = join(folder, path.endsWith('/') ? `${path}index.html` : path);
    if (isWithinDir(folder, file) && !path.includes('/.')) {
      if (await isFile(file))
        return await serveFile(request, {
          path: file,
          // The name of a built file changes with what is in it.
          cacheControl: path.startsWith('/assets/')
            ? 'public, max-age=31536000, immutable'
            : 'no-cache',
        });
      if (await isFile(join(file, 'index.html')))
        // Without the host: a web server in front of this one has its own name and `https`.
        return new Response(null, {
          status: 308,
          headers: { location: encodeURI(`/${relative(folder, file)}/`) + search },
        });
    }
    const missing = Bun.file(join(folder, '404.html'));
    return (await missing.exists())
      ? new Response(missing, { status: 404 })
      : new Response('The site is not built yet: `bun run build` makes it.\n', {
          status: 503,
        });
  };
}
