import { expect, test } from 'bun:test';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { ephemeralPort, isFree } from './free-ports';
import { ensureLocalEnvironment } from './local-env';
import { freePorts, moveToFreePorts, portsIn, withPorts } from './local-ports';

const root = resolve(import.meta.dir, '..');

async function example(): Promise<string> {
  const published = Bun.file(join(root, '.env.example'));
  return (await published.exists())
    ? published.text()
    : Bun.file(join(root, '_env.example')).text();
}

test('only the two ports move', async () => {
  const before = await example();
  const after = withPorts(before, { web: 45_000, api: 45_001 });
  expect(portsIn(after)).toEqual({ web: 45_000, api: 45_001 });
  const others = (text: string) =>
    text.split('\n').filter((line) => !/^(?:WEB|API)_PORT=/.test(line));
  expect(others(after)).toEqual(others(before));
});

test('a taken port is not free, also when it is held on every interface', async () => {
  for (const hostname of ['127.0.0.1', '0.0.0.0']) {
    const other = Bun.listen({ hostname, port: 0, socket: { data() {} } });
    try {
      expect(await isFree(other.port)).toBe(false);
    } finally {
      other.stop(true);
    }
  }
});

test('a new .env, and one that is moved, name ports nobody holds', async () => {
  const project = await mkdtemp(join(tmpdir(), 'app-ports-'));
  const taken = freePorts();
  const other = Bun.listen({
    hostname: '127.0.0.1',
    port: taken.web,
    socket: { data() {} },
  });
  const written = async () => portsIn(await readFile(join(project, '.env'), 'utf8'));
  try {
    await Bun.write(join(project, '.env.example'), await example());
    ensureLocalEnvironment(project);
    // Not "a higher one": a neighbour may have let go of a lower port in the meantime.
    const first = await written();
    expect(first).toBeDefined();
    expect(Object.values(first ?? {})).not.toContain(taken.web);

    const moved = moveToFreePorts(project);
    expect(Object.values(moved)).not.toContain(taken.web);
    expect(await written()).toEqual(moved);
  } finally {
    other.stop(true);
    await rm(project, { recursive: true, force: true });
  }
});

test('a run never gives one port to two roles, nor one a browser refuses', () => {
  const taken: number[] = [];
  for (let index = 0; index < 500; index++) taken.push(ephemeralPort(taken));
  expect(new Set(taken).size).toBe(taken.length);
  expect(taken).not.toContain(6000);
});
