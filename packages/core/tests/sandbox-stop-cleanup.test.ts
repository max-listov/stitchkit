import { afterAll, afterEach, expect, mock, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadOnDemand } from './support/load-on-demand';
import { reapAfterEachTest } from './support/process-reaper';

reapAfterEachTest();

const supported =
  process.platform === 'linux' &&
  spawnSync('/usr/bin/bwrap', [
    '--unshare-all',
    '--ro-bind',
    '/usr',
    '/usr',
    '--ro-bind',
    '/lib',
    '/lib',
    '--ro-bind-try',
    '/lib64',
    '/lib64',
    '--',
    '/usr/bin/true',
  ]).status === 0;

const unprovenCleanup = new Error('process group death not proven');
let active = false;
let failProcessStop = false;
type OwnerModule = typeof import('../src/agent-runtime/sandbox/sandbox-process-owner');
let realOwnerModule: OwnerModule | undefined;

if (supported) {
  // Capture the real module namespace dynamically before mock.module rebinds its exports.
  const captured: OwnerModule = {
    ...(await loadOnDemand(
      () => import('../src/agent-runtime/sandbox/sandbox-process-owner'),
    )),
  };
  realOwnerModule = captured;
  mock.module('../src/agent-runtime/sandbox/sandbox-process-owner', () => ({
    ...captured,
    sandboxProcessOwner(assertActive: () => void, maximum: number) {
      const owner = captured.sandboxProcessOwner(assertActive, maximum);
      if (!active) return owner;
      return new Proxy(owner, {
        get(target, prop, receiver) {
          if (prop === 'stop') {
            return async () => {
              await target.stop();
              if (failProcessStop) throw unprovenCleanup;
            };
          }
          return Reflect.get(target, prop, receiver);
        },
      });
    },
  }));
}

afterEach(() => {
  active = false;
  failProcessStop = false;
});

afterAll(() => {
  active = false;
  failProcessStop = false;
  if (realOwnerModule !== undefined) {
    const restored = realOwnerModule;
    mock.module('../src/agent-runtime/sandbox/sandbox-process-owner', () => ({
      ...restored,
    }));
  }
});

test.skipIf(!supported)(
  'stop closes the broker, removes its socket directory and releases the lease when process cleanup fails',
  async () => {
    const { createBubblewrapSandboxBackend } = await loadOnDemand(
      () => import('../src/entrypoints/agent-runtime/sandbox'),
    );
    const root = await mkdtemp(join(tmpdir(), 'sk-sandbox-stop-cleanup-'));
    const brokerTmp = join(root, 'tmp');
    const previousTmp = process.env.TMPDIR;
    active = true;
    try {
      await mkdir(brokerTmp);
      process.env.TMPDIR = brokerTmp;
      const brokerErrors: unknown[] = [];
      const backend = await createBubblewrapSandboxBackend({
        stateDirectory: join(root, 'state'),
        onBrokerError(cause) {
          brokerErrors.push(cause);
        },
      });
      const { templateKey } = await backend.prewarm({ template: 'stop-cleanup' });
      const handle = await backend.create({ template: templateKey, network: 'deny-all' });
      expect(await readdir(brokerTmp)).toHaveLength(1);

      failProcessStop = true;
      await expect(handle.stop()).rejects.toBe(unprovenCleanup);
      failProcessStop = false;

      expect(await readdir(brokerTmp)).toEqual([]);
      const reattached = await backend.create({
        template: templateKey,
        state: handle.captureState(),
        network: 'deny-all',
      });
      await reattached.stop();
      expect(brokerErrors).toEqual([]);
    } finally {
      failProcessStop = false;
      if (previousTmp === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = previousTmp;
      await rm(root, { recursive: true, force: true });
    }
  },
);

test.skipIf(!supported)(
  'a failed isolation probe removes the ephemeral session directory and keeps SANDBOX_UNAVAILABLE when process cleanup fails',
  async () => {
    const { createBubblewrapSandboxBackend, SandboxError } = await loadOnDemand(
      () => import('../src/entrypoints/agent-runtime/sandbox'),
    );
    const root = await mkdtemp(join(tmpdir(), 'sk-sandbox-probe-cleanup-'));
    active = true;
    try {
      const stateDirectory = join(root, 'state');
      // `/usr/bin/false` stands in for a Bubblewrap that cannot establish isolation.
      const brokerErrors: unknown[] = [];
      const backend = await createBubblewrapSandboxBackend({
        stateDirectory,
        executable: '/usr/bin/false',
        onBrokerError(cause) {
          brokerErrors.push(cause);
        },
      });
      const { templateKey } = await backend.prewarm({ template: 'probe-cleanup' });
      failProcessStop = true;
      const failure = await backend
        .create({ template: templateKey, network: 'deny-all' })
        .then(
          () => undefined,
          (error: unknown) => error,
        );
      failProcessStop = false;

      expect(failure).toBeInstanceOf(SandboxError);
      if (!(failure instanceof SandboxError)) return;
      expect(failure.code).toBe('SANDBOX_UNAVAILABLE');
      expect(failure.message).toBe('Bubblewrap could not establish isolation');
      expect(failure.cause).toBeInstanceOf(AggregateError);
      if (!(failure.cause instanceof AggregateError)) return;
      expect(failure.cause.errors[0]).toBeInstanceOf(SandboxError);
      expect(failure.cause.errors[1]).toBe(unprovenCleanup);

      const [nameDirectory] = await readdir(stateDirectory);
      expect(nameDirectory).toBeDefined();
      expect(await readdir(join(stateDirectory, `${nameDirectory}`, 'sessions'))).toEqual(
        [],
      );
      expect(brokerErrors).toEqual([]);
    } finally {
      failProcessStop = false;
      await rm(root, { recursive: true, force: true });
    }
  },
);
