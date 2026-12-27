import { join } from 'node:path';
import { bindProcessSignals, createServer, isLoopbackAddress } from 'stitchkit/server';
import { closeDatabase } from './db';
import { env, projectRoot } from './env';
import { openInquiries } from './inquiries';
import { pagesOf } from './pages';
import { createReceiver } from './receivers';

/** The site and its form in one process: the built pages, and `/api` beside them. */
const inquiries = await openInquiries(
  env.NOTIFY_URL ? createReceiver(env.NOTIFY_URL) : undefined,
);
const pages = pagesOf(join(projectRoot, 'dist'));

const server = createServer({
  groups: [{ pathPrefix: '/api', services: [inquiries.service] }],
  port: env.PORT,
  hostname: env.BIND_HOST,
  // A web server on this machine says who the visitor is. Nobody else is believed.
  trustProxy: { trustedPeer: isLoopbackAddress },
  rawRoutes: [
    { method: 'GET', path: '/', handler: pages },
    { method: 'HEAD', path: '/', handler: pages },
    { method: 'GET', path: '/*path', handler: pages },
    { method: 'HEAD', path: '/*path', handler: pages },
  ],
});

bindProcessSignals(server, {
  onComplete: async () => {
    await inquiries.close();
    closeDatabase();
  },
});
