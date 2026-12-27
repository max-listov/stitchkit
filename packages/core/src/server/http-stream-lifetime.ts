/** Request identity stays native: cloning it would break runtime timeout/upgrade APIs. */
interface StreamLifetime {
  cancel(): void;
  settled: Promise<void>;
}

interface RequestStreams {
  add(stream: StreamLifetime): void;
}

const requests = new WeakMap<Request, RequestStreams>();
const lifecycleOrigins = new WeakMap<Request, Request>();

/** Resolve the underlying native request whose transport lifecycle backs `request`. */
export function resolveLifecycleRequest(request: Request): Request {
  let current = request;
  const seen = new Set<Request>();
  for (;;) {
    const next = lifecycleOrigins.get(current);
    if (next === undefined || seen.has(next)) return current;
    seen.add(current);
    current = next;
  }
}

/**
 * Bind a synthetic or wrapped `forwardedRequest` to `outerRequest`'s server transport lifecycle.
 *
 * Allows `ownHttpStream` (graceful shutdown cancellation and draining) and `applyIdleTimeout`
 * (Bun `server.timeout`) to target the underlying native request even when middleware forwards
 * a newly constructed `Request`. Does not copy `RequestIngress` trust attributes.
 */
export function inheritRequestLifecycle(
  outerRequest: Request,
  forwardedRequest: Request,
): Request {
  if (outerRequest === forwardedRequest) return forwardedRequest;
  const root = resolveLifecycleRequest(outerRequest);
  if (root === forwardedRequest) return forwardedRequest;
  lifecycleOrigins.set(forwardedRequest, root);
  return forwardedRequest;
}

/** Abort-aware I/O may reject with the signal reason or wrap it as its cause. */
export function isStreamCancellation(error: unknown, signal: AbortSignal): boolean {
  return (
    signal.aborted &&
    (error === signal.reason ||
      (error instanceof Error &&
        error.name === 'AbortError' &&
        error.cause === signal.reason))
  );
}

/** Internal bridge between Fetch-clean streaming routes and their managed server. */
export function ownHttpStream(request: Request, stream: StreamLifetime): void {
  requests.get(resolveLifecycleRequest(request))?.add(stream);
}

export async function settleStreamCleanup(
  operations: readonly Promise<unknown>[],
): Promise<void> {
  const results = await Promise.allSettled(operations);
  const errors = results.flatMap((result) =>
    result.status === 'rejected' ? [result.reason] : [],
  );
  if (errors.length)
    throw new AggregateError(errors, 'HTTP stream source did not close cleanly');
}

export function createHttpStreamTracker() {
  const streams = new Map<StreamLifetime, Request>();
  const failures: unknown[] = [];
  let draining = false;

  const assertClean = () => {
    if (failures.length) {
      throw new AggregateError(failures, '[stitchkit] HTTP stream cleanup failed');
    }
  };
  return {
    bind(request: Request, onComplete: () => void): () => void {
      let handlerDone = false;
      let pending = 0;
      const complete = () => {
        if (!handlerDone || pending !== 0) return;
        requests.delete(request);
        onComplete();
      };
      requests.set(request, {
        add(stream) {
          pending += 1;
          streams.set(stream, request);
          void stream.settled.then(
            () => {
              streams.delete(stream);
              pending -= 1;
              complete();
            },
            (error: unknown) => {
              if (draining) failures.push(error);
              else console.error('[stitchkit] HTTP stream cleanup failed:', error);
              streams.delete(stream);
              pending -= 1;
              complete();
            },
          );
          if (draining) stream.cancel();
        },
      });
      return () => {
        handlerDone = true;
        complete();
      };
    },
    get pendingRequests(): number {
      return new Set(streams.values()).size;
    },
    cancel() {
      draining = true;
      for (const stream of streams.keys()) stream.cancel();
    },
    assertClean,
    async drain() {
      while (streams.size) {
        await Promise.allSettled([...streams.keys()].map((stream) => stream.settled));
      }
      assertClean();
    },
  };
}
