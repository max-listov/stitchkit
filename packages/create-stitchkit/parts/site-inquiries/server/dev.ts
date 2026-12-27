import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import type { Plugin } from 'vite';

/** A port nobody has. */
async function freePort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve));
  const address = probe.address();
  await new Promise((resolve) => probe.close(resolve));
  if (address === null || typeof address === 'string') throw new Error('No free port');
  return address.port;
}

/** During development: runs the server of the form beside Vite and restarts it after a change. */
export function formServer(): Plugin {
  let port: number;
  return {
    name: 'form-server',
    apply: (_, { command, isPreview }) => command === 'serve' && !isPreview,
    async config() {
      port = await freePort();
      return { server: { proxy: { '/api': `http://127.0.0.1:${port}` } } };
    },
    configureServer(vite) {
      // `--no-orphans`: it ends together with Vite, however Vite ends.
      const child = spawn(
        'bun',
        ['--no-orphans', '--watch', '--no-clear-screen', 'server/index.ts'],
        {
          cwd: vite.config.root,
          env: { ...process.env, PORT: String(port), BIND_HOST: '127.0.0.1' },
          stdio: ['ignore', 'inherit', 'inherit'],
        },
      );
      child.on('error', (error) =>
        vite.config.logger.error(`The form has no server: ${error.message}`),
      );
      vite.httpServer?.once('close', () => child.kill());
    },
  };
}
