/**
 * Declarative HTTP `onRequest` rate-limit hook built on {@link createRateLimiter}.
 *
 * Matches rules in declaration order, namespaces bucket keys by rule id so two
 * rules never overwrite each other's buckets, receives the ADR-0340 verified
 * `ipAddress` from `createHandler`, returns HTTP 429 with `Retry-After` and the
 * canonical StitchKit error envelope, and composes cleanly with `createTrustFence`
 * via `composeLifecycleHooks`.
 */
import { AppError } from '../contract/errors';
import { assertTimerMs } from '../internal/deadline';
import { assertPositiveSafeInteger } from '../internal/positive-integer';
import { createRateLimiter, type RateLimitConfig } from './rate-limit';
import { errorResponse } from './raw';
import type { LifecycleHooks, OnRequestInfo } from './types';

/** Context passed to {@link HttpRateLimitRule.match} and {@link HttpRateLimitRule.key}. */
export interface HttpRateLimitRuleContext {
  /** Parsed request URL. */
  readonly url: URL;
  /** Verified client IP address from ADR-0340 `trustProxy`, or `undefined` when unavailable. */
  readonly ipAddress?: string;
}

/** One declarative HTTP rate-limit rule evaluated in `onRequest`. */
export interface HttpRateLimitRule {
  /** Unique non-empty identifier used to namespace rate-limit buckets and report hits. */
  readonly id: string;
  /** Return `true` when this rule applies to the incoming request. */
  readonly match: (request: Request, context: HttpRateLimitRuleContext) => boolean;
  /**
   * Derive the per-caller bucket key (e.g. `context.ipAddress` or a header/token hash).
   * Returning `null`, `undefined`, or `''` skips this rule cleanly instead of collapsing callers.
   */
  readonly key: (
    request: Request,
    context: HttpRateLimitRuleContext,
  ) => string | null | undefined | Promise<string | null | undefined>;
  /** Bucket capacity (maximum immediate burst; positive safe integer `>= 1`). */
  readonly max: number;
  /** Refill window in milliseconds over which `max` tokens regenerate (bounded via `assertTimerMs`). */
  readonly windowMs: number;
  /** Optional safe client message in the 429 error envelope (default `'Too many requests'`). */
  readonly message?: string;
}

/** Event passed to {@link HttpRateLimitHookConfig.onLimited} when a rule refuses a request. */
export interface HttpRateLimitHit {
  /** Identifier of the rule that rejected the request. */
  readonly ruleId: string;
  /** Unprefixed key returned by `rule.key`. */
  readonly key: string;
  /** Integer `Retry-After` header value in seconds (`>= 1`). */
  readonly retryAfterSeconds: number;
  /** Rejected HTTP request. */
  readonly request: Request;
}

/** Limiter instance accepted by {@link HttpRateLimitHookConfig.limiter}. */
export interface HttpRateLimiterLike {
  check(key: string, config: RateLimitConfig): boolean;
  destroy(): void;
}

/** Configuration for {@link createHttpRateLimitHook}. */
export interface HttpRateLimitHookConfig {
  /** Non-empty ordered list of rate-limit rules evaluated before routing. */
  readonly rules: readonly HttpRateLimitRule[];
  /** Optional observer invoked whenever a request is rejected with HTTP 429. */
  readonly onLimited?: (hit: HttpRateLimitHit) => void;
  /** Optional external limiter (default: creates an owned `createRateLimiter()`). */
  readonly limiter?: HttpRateLimiterLike;
}

/** Declarative HTTP rate-limit hook returned by {@link createHttpRateLimitHook}. */
export interface HttpRateLimitHook {
  /** Compose into the server's hooks — `composeLifecycleHooks(fence.hooks, rateLimit.hooks)`. */
  readonly hooks: Pick<LifecycleHooks, 'onRequest'>;
  /** Stop the underlying limiter's sweep timer on server shutdown. */
  destroy(): void;
}

interface CompiledRule {
  readonly id: string;
  readonly match: HttpRateLimitRule['match'];
  readonly key: HttpRateLimitRule['key'];
  readonly limitConfig: RateLimitConfig;
  readonly retryAfterSeconds: number;
  readonly message: string;
}

function compileRules(rules: readonly HttpRateLimitRule[]): readonly CompiledRule[] {
  if (!Array.isArray(rules) || rules.length === 0) {
    throw new Error(
      '[stitchkit] createHttpRateLimitHook: `rules` must be a non-empty array',
    );
  }
  const seenIds = new Set<string>();
  const compiled: CompiledRule[] = [];
  for (let index = 0; index < rules.length; index += 1) {
    const rule = rules[index];
    if (
      !rule ||
      typeof rule.id !== 'string' ||
      rule.id.trim().length === 0 ||
      rule.id.includes('\0')
    ) {
      throw new TypeError(
        `[stitchkit] createHttpRateLimitHook: rules[${index}].id must be a non-empty string without NUL`,
      );
    }
    if (seenIds.has(rule.id)) {
      throw new Error(
        `[stitchkit] createHttpRateLimitHook: duplicate rule id "${rule.id}"`,
      );
    }
    seenIds.add(rule.id);
    if (typeof rule.match !== 'function' || typeof rule.key !== 'function') {
      throw new TypeError(
        `[stitchkit] createHttpRateLimitHook: rules[${index}] requires function \`match\` and \`key\``,
      );
    }
    assertPositiveSafeInteger(`HttpRateLimitRule[${index}].max`, rule.max);
    assertTimerMs(`HttpRateLimitRule[${index}].windowMs`, rule.windowMs);
    const windowSeconds = rule.windowMs / 1000;
    const retryAfterSeconds = Math.max(1, Math.ceil(windowSeconds / rule.max));
    compiled.push({
      id: rule.id,
      match: rule.match,
      key: rule.key,
      limitConfig: { max: rule.max, window: windowSeconds },
      retryAfterSeconds,
      message: rule.message ?? 'Too many requests',
    });
  }
  return compiled;
}

/**
 * Create a declarative HTTP `onRequest` rate-limit hook over {@link createRateLimiter}
 * returning HTTP 429 with `Retry-After` and the canonical StitchKit error envelope.
 */
export function createHttpRateLimitHook(
  config: HttpRateLimitHookConfig,
): HttpRateLimitHook {
  const rules = compileRules(config.rules);
  const ownsLimiter = config.limiter === undefined;
  const limiter = config.limiter ?? createRateLimiter();

  const onRequest: NonNullable<LifecycleHooks['onRequest']> = async (
    request: Request,
    info?: OnRequestInfo,
  ) => {
    const url = new URL(request.url, 'http://localhost');
    const context: HttpRateLimitRuleContext = {
      url,
      ...(info?.ipAddress !== undefined ? { ipAddress: info.ipAddress } : {}),
    };
    for (const rule of rules) {
      if (!rule.match(request, context)) continue;
      const resolvedKey = await rule.key(request, context);
      if (resolvedKey === null || resolvedKey === undefined || resolvedKey === '')
        continue;
      const namespacedKey = `${rule.id}\0${resolvedKey}`;
      if (!limiter.check(namespacedKey, rule.limitConfig)) {
        config.onLimited?.({
          ruleId: rule.id,
          key: resolvedKey,
          retryAfterSeconds: rule.retryAfterSeconds,
          request,
        });
        const response = errorResponse(
          new AppError('RATE_LIMITED', {
            message: rule.message,
            status: 429,
            retryable: true,
          }),
        );
        response.headers.set('retry-after', String(rule.retryAfterSeconds));
        return response;
      }
    }
    return undefined;
  };

  return {
    hooks: { onRequest },
    destroy() {
      if (ownsLimiter) {
        limiter.destroy();
      }
    },
  };
}
