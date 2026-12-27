import { readFile, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { stopProcessGroup } from './lane-processes';

/**
 * A new project started as its author starts it: `bun run dev`, and the address it prints. Nothing else is installed
 * or running: the project supervises its own roles.
 *
 * On ports somebody else holds, because that is where it broke once: the roles
 * answered on other ports than the addresses in `.env` named, the page refused
 * its own address and `/api` answered 500. Every process was up, so nothing but
 * asking the page and the API shows it.
 */

export type Environment = Record<string, string | undefined>;

export interface Answer {
  exitCode: number;
  output: string;
}

/** The ports the example names, so a new project has to move away from them. */
const USUAL_PORTS = [3210, 3211];

/** Well under the time after which a role that ignores its stop is killed. */
const STOP_LIMIT_MS = 15_000;
const START_LIMIT_MS = 150_000;

export async function ask(
  command: string[],
  cwd: string,
  env: Environment,
): Promise<Answer> {
  const child = Bun.spawn(command, { cwd, env, stdout: 'pipe', stderr: 'pipe' });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { exitCode, output: `${stdout}\n${stderr}` };
}

/** Holds a port the way a neighbour would; one that is taken already needs no holder. */
function hold(port: number): { stop(): void } {
  try {
    const server = Bun.serve({
      hostname: '127.0.0.1',
      port,
      fetch: () => new Response('a neighbour'),
    });
    return { stop: () => void server.stop(true) };
  } catch {
    return { stop: () => undefined };
  }
}

/** `bun run <script>` in a process group of its own, and what it has said so far. */
export function launch(script: string, cwd: string, env: Environment) {
  const child = Bun.spawn(['bun', 'run', script], {
    cwd,
    env,
    detached: true,
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const said: string[] = [];
  const listen = async (stream: ReadableStream<Uint8Array>) => {
    const decoder = new TextDecoder();
    for await (const bytes of stream) said.push(decoder.decode(bytes, { stream: true }));
  };
  const heard = Promise.all([listen(child.stdout), listen(child.stderr)]);
  return { child, heard, output: () => said.join('') };
}

type Launched = ReturnType<typeof launch>;

export interface Addresses {
  web: string;
  api: string;
}

/** The addresses it prints once every role answers, as `name  http://…`. */
export async function printedAddresses(
  script: string,
  started: Launched,
): Promise<Addresses> {
  const address = (role: string) =>
    new RegExp(`^ +${role} +(http://\\S+)$`, 'm').exec(started.output())?.[1];
  const deadline = Date.now() + START_LIMIT_MS;
  while (started.child.exitCode === null && Date.now() < deadline) {
    const [web, api] = [address('web'), address('api')];
    if (web && api) return { web, api };
    await Bun.sleep(100);
  }
  throw new Error(`\`bun run ${script}\` printed no addresses\n${started.output()}`);
}

/** The page, the API behind it and the socket, asked the way a browser asks them. */
export async function expectAnswers(web: string, api: string): Promise<void> {
  // A development page that fails still answers 200 and carries its error, so
  // the proof is a link the page can write only after it accepted its address.
  const page = await fetch(`${web}/en`);
  const html = await page.text();
  if (!page.ok || !html.includes(`<link rel="canonical" href="${web}`)) {
    const refusal = /Refusing to answer[^"\\]*/.exec(html)?.[0] ?? html.slice(0, 500);
    throw new Error(`${web}/en answered ${page.status} without its page: ${refusal}`);
  }
  const forwarded = await fetch(`${web}/api/system/status`);
  const status = await forwarded.text();
  if (!forwarded.ok || !status.includes('"status":"ok"')) {
    throw new Error(`${web}/api answered ${forwarded.status}: ${status.slice(0, 500)}`);
  }
  // The socket is dialled across origins, so the API has to admit this page.
  const handshake = await fetch(`${api}/socket.io/?EIO=4&transport=polling`, {
    headers: { origin: web },
  });
  await handshake.body?.cancel();
  if (handshake.headers.get('access-control-allow-origin') !== web) {
    throw new Error(`${api} does not admit the socket of ${web}: ${handshake.status}`);
  }
}

async function expectStopped(what: string, { web, api }: Addresses): Promise<void> {
  const deadline = Date.now() + STOP_LIMIT_MS;
  for (const address of [web, api]) {
    while (
      await fetch(address).then(
        () => true,
        () => false,
      )
    ) {
      if (Date.now() > deadline)
        throw new Error(`${address} still answers after ${what}`);
      await Bun.sleep(100);
    }
  }
}

/** Starts it, asks it everything a browser would, and ends it with `signal`. */
async function proveRun(input: {
  script: string;
  /** Ctrl-C, or the terminal closed: both reach the whole foreground group. */
  signal: 'SIGINT' | 'SIGHUP';
  generated: string;
  env: Environment;
  meanwhile?: (addresses: Addresses) => Promise<void>;
}): Promise<Addresses> {
  const { script, signal, generated, env } = input;
  const started = launch(script, generated, env);
  try {
    const addresses = await printedAddresses(script, started);
    if (USUAL_PORTS.some((port) => addresses.web.endsWith(`:${port}`))) {
      throw new Error(`${script} took a port of its neighbour: ${addresses.web}`);
    }
    await expectAnswers(addresses.web, addresses.api);
    // The name people type for the same address.
    await expectAnswers(addresses.web.replace('127.0.0.1', 'localhost'), addresses.api);
    await input.meanwhile?.(addresses);

    const asked = performance.now();
    process.kill(-started.child.pid, signal);
    const exitCode = await started.child.exited;
    const took = Math.round(performance.now() - asked);
    if (signal === 'SIGINT' && (exitCode !== 0 || took > STOP_LIMIT_MS)) {
      throw new Error(
        `Ctrl-C ended ${script} with ${exitCode} in ${took} ms\n${started.output()}`,
      );
    }
    await expectStopped(`${signal} of ${script}`, addresses);
    return addresses;
  } finally {
    await stopProcessGroup(started.child);
    await started.heard;
  }
}

/** Needs a built project: `bun run start` is proven on that build. */
export async function proveStandAlone(input: {
  generated: string;
  env: Environment;
}): Promise<void> {
  const { generated, env } = input;
  const file = join(generated, '.env');
  const dev = () => ask(['bun', 'run', 'dev'], generated, env);
  const neighbours = USUAL_PORTS.map(hold);
  try {
    // The first `dev` of a new project writes it.
    await rm(file, { force: true });
    const shared = { generated, env };
    const { web } = await proveRun({
      ...shared,
      script: 'dev',
      signal: 'SIGINT',
      meanwhile: async () => {
        const again = await dev();
        if (again.exitCode === 0 || !again.output.includes('bun run env:ports')) {
          throw new Error(`a second dev started on taken ports\n${again.output}`);
        }
      },
    });
    // Nothing handles a closed terminal, so the owner dies at once and the roles after it.
    await proveRun({ ...shared, script: 'dev', signal: 'SIGHUP' });
    // After development, because a build stays current until its source changes.
    await proveRun({ ...shared, script: 'start', signal: 'SIGINT' });

    // A neighbour that comes later: named, and never taken for this project.
    const late = hold(Number(new URL(web).port));
    const refused = await dev();
    late.stop();
    if (refused.exitCode === 0 || !refused.output.includes('bun run env:ports')) {
      throw new Error(`dev started on a taken port\n${refused.output}`);
    }
  } finally {
    for (const neighbour of neighbours) neighbour.stop();
  }
}

/**
 * The same project with StitchDevKit, added by the command a person types: its
 * declaration expands into a stand and a release without an edit, and the stand
 * answers on ports somebody else holds before StitchDevKit is removed again.
 */
export async function proveDevKitAdded(input: {
  generated: string;
  generator: string;
  env: Environment;
}): Promise<void> {
  const { generated, generator, env } = input;
  const devkit = ['bun', 'x', '--no-install', 'devkit'];
  for (const command of [
    ['bun', generator, 'devkit', 'add', generated],
    [...devkit, 'explain'],
    [...devkit, 'dev', 'explain'],
  ]) {
    const { exitCode, output } = await ask(command, generated, env);
    if (exitCode !== 0) throw new Error(`${command.join(' ')} failed\n${output}`);
  }
  await proveDevKitStand({ generated, env });
  const removed = await ask(
    ['bun', generator, 'devkit', 'remove', generated],
    generated,
    env,
  );
  if (removed.exitCode !== 0) {
    throw new Error(`devkit remove failed\n${removed.output}`);
  }
}

/**
 * The stand of StitchDevKit started on ports somebody else holds. The one address it prints has to
 * open the page, the API behind it and the socket, with `.env` as the project wrote it. The stand is
 * removed again, whatever happened.
 */
export async function proveDevKitStand(input: {
  generated: string;
  env: Environment;
}): Promise<void> {
  const { generated, env } = input;
  const linux = process.platform === 'linux';
  const uid = process.getuid?.();
  const ownerUid = linux ? (await stat(generated)).uid : undefined;
  const baseCommand =
    linux && uid !== 0
      ? [
          'sudo',
          '--non-interactive',
          'env',
          `PATH=${env.PATH ?? Bun.env.PATH ?? ''}`,
          `HOME=${env.HOME ?? Bun.env.HOME ?? ''}`,
          process.execPath,
          'x',
          '--no-install',
          'devkit',
          'dev',
        ]
      : [process.execPath, 'x', '--no-install', 'devkit', 'dev'];
  const devkit = (...args: string[]) => ask([...baseCommand, ...args], generated, env);
  const upArgs = [
    'up',
    ...(linux ? ['--bun-path', process.execPath] : []),
    ...(linux && ownerUid === 0 ? ['--allow-root'] : []),
  ];
  const settings = () => readFile(join(generated, '.env'), 'utf8');
  const before = await settings();
  const neighbours = USUAL_PORTS.map(hold);
  try {
    const up = await devkit(...upArgs);
    const web = /^Open (http:\/\/\S+)$/m.exec(up.output)?.[1];
    if (up.exitCode !== 0 || !web)
      throw new Error(`devkit dev up printed no address to open\n${up.output}`);
    // A unit of systemd and a plist of launchd write an address differently; the port is one number.
    const { output } = await devkit('ports', 'api', '--json');
    const port = /"ports":\s*\[\s*(\d+)\s*\]/.exec(output)?.[1];
    if (!port)
      throw new Error(`The API of the stand listens on no single port\n${output}`);
    await expectAnswers(web, `http://127.0.0.1:${port}`);
    if ((await settings()) !== before) throw new Error('The stand changed .env');
  } finally {
    for (const neighbour of neighbours) neighbour.stop();
    const removed = await devkit('remove');
    if (removed.exitCode !== 0)
      console.error(`The stand was not removed\n${removed.output}`);
  }
}
