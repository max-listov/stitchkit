import { createRateLimiter, isLoopbackAddress, rateLimited } from 'stitchkit/server';

export interface VisitorLimit {
  /** Counts one try, and refuses it with `429` when there were too many. */
  take(address: string | undefined): void;
  close(): void;
}

/**
 * How often one visitor may do something, and how often all of them together.
 *
 * Behind a proxy that does not pass the address of a visitor on, everybody has the address
 * of this machine, and the common limit is the only one that means anything.
 */
export function createVisitorLimit(settings: {
  windowSeconds: number;
  each: number;
  together: number;
}): VisitorLimit {
  const limiter = createRateLimiter();
  const { windowSeconds: window, each, together } = settings;
  return {
    take(address) {
      const known = address !== undefined && !isLoopbackAddress(address);
      if (known && !limiter.check(`from ${address}`, { window, max: each }))
        rateLimited();
      if (!limiter.check('together', { window, max: together })) rateLimited();
    },
    close: () => limiter.destroy(),
  };
}
