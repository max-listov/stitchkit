/**
 * `Bun.build` in a process of its own. It writes an unfinished program of about 100 MB into the directory
 * it runs in and cannot be stopped, so inside the caller it would need the directory of the whole process
 * and outlive the wish for it. Plugins stay in the caller, where their functions are, and are asked.
 */

/** What a plugin asked to be called for: `id` is its place among the callbacks of that kind. */
interface Hook {
  readonly on: 'onLoad' | 'onResolve';
  readonly id: number;
  readonly constraints: Bun.PluginConstraints;
}

/** What came of a build. */
interface Built {
  readonly success: boolean;
  readonly logs: readonly (Pick<BuildMessage, 'level' | 'message' | 'position'> & {
    /** All of it, with the place in the code. */
    readonly text: string;
  })[];
  readonly outputs: readonly Pick<
    Bun.BuildArtifact,
    'path' | 'kind' | 'loader' | 'hash'
  >[];
  readonly metafile: Bun.BuildMetafile | undefined;
}

/** From the caller to the build. */
type Told =
  | {
      readonly kind: 'build';
      readonly config: Bun.BuildConfig;
      readonly plugins: readonly {
        readonly name: string;
        readonly hooks: readonly Hook[];
      }[];
    }
  | { readonly kind: 'loaded'; readonly call: number; readonly value: Bun.OnLoadResult }
  | {
      readonly kind: 'resolved';
      readonly call: number;
      readonly value: Bun.OnResolveResult | null | undefined;
    }
  | { readonly kind: 'refused'; readonly call: number; readonly message: string }
  | { readonly kind: 'defer'; readonly call: number };

/** From the build to the caller. */
type Said =
  | {
      readonly kind: 'load';
      readonly call: number;
      readonly id: number;
      readonly args: Omit<Bun.OnLoadArgs, 'defer'>;
    }
  | {
      readonly kind: 'resolve';
      readonly call: number;
      readonly id: number;
      readonly args: Bun.OnResolveArgs;
    }
  | { readonly kind: 'parsed'; readonly call: number }
  | { readonly kind: 'failed'; readonly message: string }
  | { readonly kind: 'built'; readonly built: Built };

/**
 * The program of that process. It is started from its own text, so it names nothing of this module, and
 * a project that bundles StitchKit has no file more to carry.
 */
function buildHere(): void {
  const waiting = new Map<number, PromiseWithResolvers<Told>>();
  const defers = new Map<number, Bun.OnLoadArgs['defer']>();
  const say = (said: Said) => process.send?.(said);
  let calls = 0;
  const ask = (question: (call: number) => Said, defer?: Bun.OnLoadArgs['defer']) => {
    calls += 1;
    const answer = Promise.withResolvers<Told>();
    waiting.set(calls, answer);
    if (defer) defers.set(calls, defer);
    say(question(calls));
    return answer.promise;
  };
  const build = async ({ config, plugins }: Extract<Told, { kind: 'build' }>) => {
    const { success, logs, outputs, metafile } = await Bun.build({
      ...config,
      plugins: plugins.map(({ name, hooks }) => ({
        name,
        setup(builder) {
          for (const { on, id, constraints } of hooks)
            if (on === 'onLoad')
              builder.onLoad(constraints, async ({ path, namespace, loader, defer }) => {
                const told = await ask(
                  (call) => ({
                    kind: 'load',
                    call,
                    id,
                    args: { path, namespace, loader },
                  }),
                  defer,
                );
                return told.kind === 'loaded' ? told.value : undefined;
              });
            else
              builder.onResolve(constraints, async (args) => {
                const told = await ask((call) => ({
                  ...{ kind: 'resolve', call, id },
                  args: { ...args },
                }));
                return told.kind === 'resolved' ? told.value : undefined;
              });
        },
      })),
    });
    say({
      kind: 'built',
      built: {
        success,
        logs: logs.map((log) => ({
          ...{ level: log.level, message: log.message, text: String(log) },
          position: log.position && { ...log.position },
        })),
        outputs: outputs.map(({ path, kind, loader, hash }) => ({
          path,
          kind,
          loader,
          hash,
        })),
        metafile,
      },
    });
  };
  // The caller is gone, or has what it wanted.
  process.on('disconnect', () => process.exit(0));
  process.on('message', (told: Told) => {
    const fail = (cause: unknown) =>
      say({
        kind: 'failed',
        message: cause instanceof Error ? cause.message : String(cause),
      });
    if (told.kind === 'build') {
      build(told).catch(fail);
      return;
    }
    if (told.kind === 'defer') {
      const { call } = told;
      Promise.resolve(defers.get(call)?.()).then(
        () => say({ kind: 'parsed', call }),
        fail,
      );
      return;
    }
    const answer = waiting.get(told.call);
    waiting.delete(told.call);
    defers.delete(told.call);
    if (told.kind === 'refused') answer?.reject(new Error(told.message));
    else answer?.resolve(told);
  });
}

/** The callbacks of the plugins, and what the build has to know of them. */
async function registered(config: Bun.BuildConfig) {
  const loads: Bun.OnLoadCallback[] = [];
  const resolves: Bun.OnResolveCallback[] = [];
  const starts: Bun.OnStartCallback[] = [];
  const ends: Bun.OnEndCallback[] = [];
  const plugins: { name: string; hooks: Hook[] }[] = [];
  // One object for all, because a plugin may change it.
  const shown = { ...config, plugins: [...(config.plugins ?? [])] };
  for (const plugin of config.plugins ?? []) {
    const hooks: Hook[] = [];
    const cannot = (what: string) => () => {
      throw new Error(
        `the plugin ${plugin.name} uses ${what} of the builder, which buildBunProgram does not have`,
      );
    };
    const builder: Bun.PluginBuilder = {
      config: shown,
      onStart(callback) {
        starts.push(callback);
        return builder;
      },
      onEnd(callback) {
        ends.push(callback);
        return builder;
      },
      onLoad(constraints, callback) {
        hooks.push({ on: 'onLoad', id: loads.push(callback) - 1, constraints });
        return builder;
      },
      onResolve(constraints, callback) {
        hooks.push({ on: 'onResolve', id: resolves.push(callback) - 1, constraints });
        return builder;
      },
      onBeforeParse: cannot('onBeforeParse'),
      module: cannot('module'),
    };
    // Bun has more than its types say, for plugins written for esbuild. Those get a refusal too.
    await plugin.setup(
      new Proxy(builder, {
        get: (own, name) =>
          name in own ? Reflect.get(own, name) : cannot(String(name))(),
      }),
    );
    plugins.push({ name: plugin.name, hooks });
  }
  return { loads, resolves, starts, ends, plugins, config: { ...shown, plugins: [] } };
}

function outputOf({ success, logs, outputs, metafile }: Built): Bun.BuildOutput {
  return {
    success,
    logs: logs.map(({ level, message, position, text }) => ({
      ...{ name: 'BuildMessage', level, message, position },
      toString: () => text,
    })),
    outputs: outputs.map(({ path, ...output }) =>
      Object.assign(Bun.file(path), { path, ...output, sourcemap: null }),
    ),
    ...(metafile && { metafile }),
  };
}

/**
 * Builds in `cwd`. When `signal` says so the process is killed, and this throws its reason once nothing
 * of it runs.
 */
export async function buildApart(
  options: Bun.BuildConfig,
  { cwd, signal }: { readonly cwd: string; readonly signal?: AbortSignal | undefined },
): Promise<Bun.BuildOutput> {
  const { loads, resolves, starts, ends, plugins, config } = await registered(options);
  for (const start of starts) await start();
  signal?.throwIfAborted();

  const parsed = new Map<number, () => void>();
  let last: Said | undefined;
  const answer = async (
    said: Extract<Said, { kind: 'load' | 'resolve' }>,
    tell: (told: Told) => void,
  ): Promise<Told> => {
    const { call, id } = said;
    if (said.kind === 'resolve')
      return { kind: 'resolved', call, value: await resolves[id]?.(said.args) };
    const defer = () =>
      new Promise<void>((resolve) => {
        parsed.set(call, resolve);
        tell({ kind: 'defer', call });
      });
    return { kind: 'loaded', call, value: await loads[id]?.({ ...said.args, defer }) };
  };

  const { BUN_OPTIONS: _, ...env } = process.env;
  const child = Bun.spawn(
    [process.execPath, '--config=/dev/null', '-e', `(${buildHere.toString()})()`],
    {
      cwd,
      // A compiled program is Bun with it.
      env: { ...env, BUN_BE_BUN: '1' },
      stdio: ['ignore', 'inherit', 'inherit'],
      serialization: 'advanced',
      ipc(said: Said) {
        if (said.kind === 'parsed') parsed.get(said.call)?.();
        else if (said.kind === 'load' || said.kind === 'resolve')
          answer(said, (told) => child.send(told))
            .then((told) => child.send(told))
            .catch((cause: unknown) => {
              const message = cause instanceof Error ? cause.message : String(cause);
              try {
                child.send({ kind: 'refused', call: said.call, message } satisfies Told);
              } catch {
                // The process is gone and waits for no answer: how it ended is said below.
              }
            });
        else {
          last = said;
          child.disconnect();
        }
      },
    },
  );
  const stop = () => child.kill('SIGKILL');
  signal?.addEventListener('abort', stop, { once: true });
  try {
    if (signal?.aborted) stop();
    else child.send({ kind: 'build', config, plugins } satisfies Told);
  } catch (cause) {
    stop();
    throw cause;
  } finally {
    await child.exited;
    signal?.removeEventListener('abort', stop);
  }
  signal?.throwIfAborted();
  if (last?.kind === 'failed') throw new Error(last.message);
  if (last?.kind !== 'built') {
    const how = child.signalCode ?? `code ${child.exitCode}`;
    const text = `the compiler ended with ${how} before it was done`;
    const log = { level: 'error', message: text, position: null, text } as const;
    return outputOf({ success: false, logs: [log], outputs: [], metafile: undefined });
  }
  const output = outputOf(last.built);
  for (const end of ends) await end(output);
  return output;
}
