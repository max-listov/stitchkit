/**
 * Prints the first two neighbouring ports nobody uses, the web role's first:
 * 3210 and 3211 on a machine where they are free.
 */
const FIRST = 3210;
const PAIRS = 100;

/**
 * Whether a program could listen on this port and be the one that answers.
 *
 * Asked by calling before listening: macOS lets a program bind 127.0.0.1 while
 * another holds the same port on every interface, and then either may answer.
 */
export async function isFree(port: number): Promise<boolean> {
  const answers = await Promise.all(
    ['127.0.0.1', '::1'].map((hostname) => accepts(hostname, port)),
  );
  if (answers.includes(true)) return false;
  try {
    Bun.listen({ hostname: '127.0.0.1', port, socket: { data() {} } }).stop(true);
    return true;
  } catch {
    return false;
  }
}

async function accepts(hostname: string, port: number): Promise<boolean> {
  try {
    const socket = await Bun.connect({ hostname, port, socket: { data() {} } });
    socket.end();
    return true;
  } catch {
    // Refused, or this machine has no such address: nobody answers there.
    return false;
  }
}

/** Ports above 1023 that browsers and `fetch` refuse to open, whoever listens there. */
const REFUSED_BY_BROWSERS = new Set([
  1719, 1720, 1723, 2049, 3659, 4045, 4190, 5060, 5061, 6000, 6566, 6665, 6666, 6667,
  6668, 6669, 6679, 6697, 10080,
]);

/**
 * A port for one run of a check, chosen by the system.
 *
 * `taken` names the ports this run already chose: the system may offer one again
 * as soon as it is let go, and two roles then share it.
 */
export function ephemeralPort(taken: readonly number[] = []): number {
  const held: Array<{ stop(closeConnections: boolean): void }> = [];
  try {
    for (let attempt = 0; attempt < 32; attempt++) {
      const listener = Bun.listen({
        hostname: '127.0.0.1',
        port: 0,
        socket: { data() {} },
      });
      held.push(listener);
      const { port } = listener;
      if (!taken.includes(port) && !REFUSED_BY_BROWSERS.has(port)) return port;
    }
    throw new Error('The system offered no usable port in 32 attempts');
  } finally {
    for (const listener of held) listener.stop(true);
  }
}

if (import.meta.main) {
  for (let pair = 0; pair < PAIRS; pair++) {
    const web = FIRST + pair * 2;
    if ((await isFree(web)) && (await isFree(web + 1))) {
      console.log(`${web} ${web + 1}`);
      process.exit(0);
    }
  }
  console.error(`every port from ${FIRST} to ${FIRST + PAIRS * 2 - 1} is taken`);
  process.exit(1);
}
