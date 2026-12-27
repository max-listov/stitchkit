import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { Plugin } from 'vite';
import site from '../src/content/site.json' with { type: 'json' };

type Render = typeof import('../src/render');

/** Vite hands over a module of any shape, so its shape is looked at once. */
function renderOf(module: object): Render {
  const isRender = (value: object): value is Render =>
    'render' in value && 'files' in value;
  if (isRender(module)) return module;
  throw new Error(`${ENTRY} has to export \`render\` and \`files\``);
}

const ENTRY = 'src/render.tsx';
const RENDER = 'node_modules/.ready-pages';

function loadOnDemand(load: () => Promise<object>): Promise<object> {
  return load();
}

/** The page with its words in it. A `$` in them has no meaning of its own. */
function fill(template: string, page: ReturnType<Render['render']>): string {
  return template
    .replace('<html lang="en"', () => `<html lang="${page.language}"`)
    .replace('<!--head-->', () => page.head)
    .replace('<!--page-->', () => page.body);
}

/**
 * Every page as a file with its text in it, so a search engine, a messenger and a browser
 * without JavaScript read the same words. During development the page is made for each request
 * by the same code.
 */
export function readyPages(): Plugin {
  return {
    name: 'ready-pages',
    config: () => ({
      appType: 'mpa',
      builder: {},
      environments: {
        ssr: {
          build: { outDir: RENDER, ssr: true, rolldownOptions: { input: ENTRY } },
        },
      },
    }),

    configureServer(server) {
      server.middlewares.use(async (request, response, next) => {
        const path = new URL(request.url ?? '/', 'http://site').pathname;
        const isPage =
          request.headers.accept?.includes('text/html') && !/\.\w+$/.test(path);
        if (!isPage) return next();
        try {
          const { render } = renderOf(await server.ssrLoadModule(`/${ENTRY}`));
          const page = render(path);
          const template = await readFile(join(server.config.root, 'index.html'), 'utf8');
          const html = fill(await server.transformIndexHtml(path, template), page);
          response.writeHead(page.status, { 'content-type': 'text/html; charset=utf-8' });
          response.end(html);
        } catch (error) {
          if (error instanceof Error) server.ssrFixStacktrace(error);
          next(error);
        }
      });
    },

    async buildApp(builder) {
      const { client, ssr } = builder.environments;
      if (!client || !ssr) throw new Error('The site needs both of its builds');
      await builder.build(client);
      await builder.build(ssr);
      const { root } = builder.config;
      const output = resolve(root, client.config.build.outDir);
      const code = pathToFileURL(join(root, RENDER, 'render.js')).href;
      const { files, render } = renderOf(
        // load-on-demand: the build above has just made this file
        await loadOnDemand(() => import(`${code}?${Date.now()}`)),
      );
      const template = await readFile(join(output, 'index.html'), 'utf8');
      for (const [file, content] of Object.entries(files)) {
        const target = join(output, file);
        await mkdir(dirname(target), { recursive: true });
        await writeFile(
          target,
          'page' in content ? fill(template, render(content.page)) : content.text,
        );
      }
      await rm(join(root, RENDER), { recursive: true, force: true });
      if (new URL(site.address).hostname === 'example.com')
        builder.config.logger.warn(
          'The address in src/content/site.json is still example.com: links in search engines and messengers will lead there.',
        );
    },
  };
}
