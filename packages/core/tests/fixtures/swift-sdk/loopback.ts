// Pipe this process's one line of stdout into the compiled Watch.swift fixture.
const attempts: string[] = [];
const server = Bun.serve<string>({
  hostname: '127.0.0.1',
  port: 0,
  async fetch(req, host) {
    const { pathname } = new URL(req.url);
    if (pathname === '/finish') {
      const expected = (await req.text()).split(',');
      // Wait for the peer to observe cancellation, independently of session teardown.
      for (let i = 0; i < 200 && host.pendingWebSockets; i++) await Bun.sleep(10);
      const clean =
        host.pendingWebSockets === 0 &&
        attempts.length === expected.length &&
        attempts.every((value, i) => value === expected[i]);
      console.error(
        `${attempts.length} attempts, ${host.pendingWebSockets} open sockets`,
      );
      clearTimeout(deadline);
      void host.stop();
      return new Response(null, { status: clean ? 204 : 409 });
    }
    const scenario = req.headers.get('x-scenario');
    if (!scenario || pathname !== '/updates/state')
      return new Response(null, { status: 400 });
    attempts.push(scenario);
    if (['401', '403', '503'].includes(scenario)) {
      return new Response('private response', { status: Number(scenario) });
    }
    if (host.upgrade(req, { data: scenario })) return;
    return new Response(null, { status: 400 });
  },
  websocket: {
    open(socket) {
      switch (socket.data) {
        case 'drop':
          socket.terminate();
          break;
        case 'invalid':
          socket.send('{"private":');
          break;
        case 'cancel':
        case 'callback':
          socket.send('{"mode":"ready","items":[],"note":null}');
          break;
        default:
          socket.close(Number(socket.data), 'private close reason');
      }
    },
    message() {
      throw new Error('Unexpected client message');
    },
  },
});

const deadline = setTimeout(() => {
  process.exitCode = 1;
  void server.stop(true);
}, 30_000);
console.log(server.url.href);
