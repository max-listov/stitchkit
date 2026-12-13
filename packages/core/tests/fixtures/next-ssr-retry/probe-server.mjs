import assert from 'node:assert/strict';
import { createHook } from 'node:async_hooks';
import { createServer } from 'node:http';
import next from 'next';

export async function listen(handler) {
  const server = createServer(handler);
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const url = `http://127.0.0.1:${server.address().port}`;
  return {
    url,
    async close() {
      await new Promise((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
      assert.equal(server.listening, false);
    },
  };
}

export async function render(run) {
  const application = next({ dev: false, dir: process.cwd() });
  try {
    await application.prepare();
    const server = await listen(application.getRequestHandler());
    try {
      return await run(server.url);
    } finally {
      await server.close();
    }
  } finally {
    await application.close();
  }
}

// Keep IDs only. Retaining Timeout objects here would retain the request being measured.
export function observeTimers() {
  const active = new Map();
  const hook = createHook({
    init(id, type, _trigger, resource) {
      if (type === 'Timeout') active.set(id, resource._idleTimeout);
    },
    destroy(id) {
      active.delete(id);
    },
  }).enable();
  return async () => {
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));
    hook.disable();
    const delays = [...active.values()];
    return {
      total: delays.length,
      defaults: delays.filter((n) => n === 60137).length,
      overrides: delays.filter((n) => n === 300113).length,
    };
  };
}
