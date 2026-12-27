// A stream whose every write ends inside the next frame, so a reader never finds its buffer empty.
import { rmSync } from 'node:fs';

/** One write: a power of two, so a read of many writes ends where a write does. */
const PERIOD = 8 * 1024;
const FRAME = PERIOD - '1ff8\r\n\r\n'.length;
const SIZE = FRAME.toString(16);
const HEAD =
  'HTTP/1.1 200 OK\r\nContent-Type: application/x-ndjson\r\nTransfer-Encoding: chunked\r\n\r\n';

const frame = (() => {
  const [open, close] = ['{"type":"data","data":"', '"}\n'];
  return `${open}${'x'.repeat(FRAME - open.length - close.length)}${close}`;
})();
/** The rest of a chunk whose size was begun by the write before, and the beginning of the next size. */
const next = Buffer.from(`${SIZE.slice(2)}\r\n${frame}\r\n${SIZE.slice(0, 2)}`);

export function serveJoinedFrames(socket: string) {
  rmSync(socket, { force: true });
  const listener = Bun.listen<{ left: Buffer; asked: boolean }>({
    unix: socket,
    socket: {
      open(peer) {
        peer.data = { left: Buffer.from(HEAD + SIZE.slice(0, 2)), asked: false };
      },
      data(peer) {
        if (peer.data.asked) return;
        peer.data.asked = true;
        push(peer);
      },
      drain: push,
    },
  });
  function push(peer: Bun.Socket<{ left: Buffer; asked: boolean }>) {
    while (true) {
      const sent = peer.write(peer.data.left);
      // Closed, or the connection takes no more for now.
      if (sent < 0) return;
      if (sent < peer.data.left.length) {
        peer.data.left = peer.data.left.subarray(sent);
        return;
      }
      peer.data.left = next;
    }
  }
  return { stop: () => listener.stop(true) };
}
