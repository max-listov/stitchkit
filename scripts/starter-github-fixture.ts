/** GitHub as the repository example asks it, so its lane depends on nobody's rate limit. */
export function startGitHubFixture(): ReturnType<typeof Bun.serve> {
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(request) {
      const url = new URL(request.url);
      if (request.method !== 'GET') return new Response(null, { status: 405 });

      if (url.pathname === '/repos/max-listov/stitchkit') {
        return Response.json({
          full_name: 'max-listov/stitchkit',
          description: 'Contract-first backend framework for Bun and Node',
          html_url: 'https://github.com/max-listov/stitchkit',
          language: 'TypeScript',
          visibility: 'public',
          stargazers_count: 2,
          forks_count: 0,
          open_issues_count: 0,
        });
      }

      if (url.pathname === '/repos/max-listov/stitchkit/commits') {
        const lastPage = new URL(
          '/repos/max-listov/stitchkit/commits?per_page=1&page=57',
          server.url,
        );
        return Response.json(
          [
            {
              sha: '4fb99240c34b28da95ea3ac2f43f7132244a97c0',
              commit: {
                message: 'release(core): ship operational APIs and Bun retry in 0.48.1',
                author: { date: '2026-08-14T12:00:00.000Z' },
                committer: { date: '2026-08-14T12:00:00.000Z' },
              },
            },
          ],
          { headers: { Link: `<${lastPage}>; rel="last"` } },
        );
      }

      return new Response(null, { status: 404 });
    },
  });
  return server;
}
