/**
 * What firing and setting a schedule write: the new row, the durable failure
 * of a dispatch, and the settlement of a claimed occurrence. Each runs in one
 * store transaction with the conversation event that records it.
 */
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { canonicalizeIanaTimeZone, type IanaTimeZone } from '../../contract/time-zone';
import { assertPositiveSafeInteger } from '../../internal/positive-integer';
import type { AgentCompanionHost } from './companion-host';
import { type AgentSchedule, AgentScheduleSchema } from './schedule-contract';
import { SqlIntegerSchema } from './sql-rows';

export interface ScheduleRequest {
  conversationId: string;
  input: z.infer<typeof z.json>;
  at?: string;
  afterMs?: number;
  everyMs?: number;
  timeZone?: string;
}

/** One claimed occurrence of a schedule, as the process that claimed it sees it. */
export interface ClaimedFiring {
  readonly schedule: AgentSchedule;
  readonly occurrence: number;
  readonly now: () => Date;
  readonly owner: string;
}

/** Validate a request and build the schedule it describes; nothing is written. */
export function newSchedule(request: ScheduleRequest, observedAt: Date): AgentSchedule {
  const modes = [
    request.at !== undefined,
    request.afterMs !== undefined,
    request.everyMs !== undefined,
  ];
  if (modes.filter(Boolean).length !== 1)
    throw new TypeError('Declare exactly one schedule mode');
  if (request.everyMs !== undefined && !request.timeZone) {
    throw new TypeError('Repeating schedules require an explicit timeZone');
  }
  let canonicalTimeZone: IanaTimeZone | undefined;
  if (request.timeZone !== undefined) {
    const resolved = canonicalizeIanaTimeZone(request.timeZone);
    if (resolved === null) {
      throw new TypeError(`Unknown schedule timeZone: ${request.timeZone}`);
    }
    canonicalTimeZone = resolved;
  }
  const kind =
    request.at !== undefined ? 'at' : request.afterMs !== undefined ? 'after' : 'every';
  const intervalMs = request.everyMs;
  const delay = request.afterMs ?? request.everyMs;
  assertPositiveSafeInteger('Schedule delay', delay);
  const nextAt = request.at
    ? new Date(z.iso.datetime({ offset: true }).parse(request.at)).toISOString()
    : new Date(observedAt.getTime() + (delay ?? 0)).toISOString();
  const schedule = AgentScheduleSchema.parse({
    id: randomUUID(),
    conversationId: request.conversationId,
    kind,
    nextAt,
    ...(intervalMs !== undefined && { intervalMs }),
    ...(canonicalTimeZone !== undefined && { timeZone: canonicalTimeZone }),
    input: z.json().parse(request.input),
    state: 'scheduled',
    occurrence: 0,
    createdAt: observedAt.toISOString(),
    updatedAt: observedAt.toISOString(),
  });
  return schedule;
}

export async function insertSchedule(
  host: AgentCompanionHost,
  schedule: AgentSchedule,
  maxActivePerConversation: number,
): Promise<void> {
  await host.transaction(schedule.conversationId, async (scope) => {
    // Counted in the transaction that inserts, so two concurrent requests
    // cannot both take the last place.
    const active = z.object({ active: SqlIntegerSchema }).parse(
      await scope.get(
        `
            SELECT COUNT(*) AS active FROM ${host.tables.schedules}
            WHERE conversation_id = ? AND state = 'scheduled'
          `,
        [schedule.conversationId],
      ),
    ).active;
    if (active >= maxActivePerConversation)
      throw new TypeError(
        `The conversation already holds ${active} active schedules, the limit is ${maxActivePerConversation}`,
      );
    await scope.run(
      `
        INSERT INTO ${host.tables.schedules} (
          id, conversation_id, kind, next_at, interval_ms, time_zone,
          input_payload, state, occurrence, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 'scheduled', 0, ?, ?)
      `,
      [
        schedule.id,
        schedule.conversationId,
        schedule.kind,
        schedule.nextAt,
        schedule.intervalMs ?? null,
        schedule.timeZone ?? null,
        JSON.stringify(schedule.input),
        schedule.createdAt,
        schedule.updatedAt,
      ],
    );
    await scope.appendEvent({
      conversationId: schedule.conversationId,
      kind: 'schedule/set',
      occurredAt: schedule.createdAt,
      payload: { id: schedule.id, kind: schedule.kind, nextAt: schedule.nextAt },
    });
  });
}

/** A settlement is valid only for this unexpired attempt and unchanged occurrence. */
function holdsClaim(raw: unknown, firing: ClaimedFiring, at: string): boolean {
  if (raw === null || raw === undefined) return false;
  const row = z
    .object({
      state: z.string(),
      claim_owner: z.string().nullable(),
      claim_until: z.string().nullable(),
      occurrence: SqlIntegerSchema,
      next_at: z.string(),
    })
    .parse(raw);
  return (
    row.state === 'scheduled' &&
    row.claim_owner === firing.owner &&
    row.claim_until !== null &&
    row.claim_until > at &&
    row.occurrence === firing.schedule.occurrence &&
    row.next_at === firing.schedule.nextAt
  );
}

/** Every failed attempt writes its reason twice; a long one would grow the journal without end. */
const MAX_FAILURE_REASON = 1_000;

/** The next slot of a recurring schedule strictly after `observedAt`, on its original cadence. */
function nextSlot(schedule: AgentSchedule, observedAt: Date, intervalMs: number): string {
  const due = new Date(schedule.nextAt).getTime();
  const slots = Math.max(1, Math.floor((observedAt.getTime() - due) / intervalMs) + 1);
  return new Date(due + slots * intervalMs).toISOString();
}

/**
 * Retry delay is durable, capped at a minute, and never changes the occurrence's due time.
 *
 * `maxAttempts` bounds one occurrence, not the schedule: a one-off becomes
 * `failed`, a recurring schedule gives up this occurrence and waits for its
 * next slot — an outage longer than the retries does not end a recurring job.
 */
export async function recordDispatchFailure(
  host: AgentCompanionHost,
  firing: ClaimedFiring,
  reason: string,
  maxAttempts: number,
  explicitlyTerminal = false,
): Promise<void> {
  const { schedule, occurrence } = firing;
  const characters = Array.from(reason);
  const message =
    characters.length > MAX_FAILURE_REASON
      ? `${characters.slice(0, MAX_FAILURE_REASON).join('')}…`
      : reason;
  await host.transaction(schedule.conversationId, async (scope) => {
    const at = firing.now().toISOString();
    const raw = await scope.get(
      `
      SELECT state, claim_owner, claim_until, occurrence, next_at
      FROM ${host.tables.schedules} WHERE id = ?
    `,
      [schedule.id],
    );
    if (!holdsClaim(raw, firing, at)) return;
    const attempts = Math.min((schedule.attempts ?? 0) + 1, Number.MAX_SAFE_INTEGER);
    const exhausted = !explicitlyTerminal && attempts >= maxAttempts;
    if (exhausted && schedule.kind === 'every' && schedule.intervalMs) {
      const nextAt = nextSlot(schedule, firing.now(), schedule.intervalMs);
      await scope.run(
        `
        UPDATE ${host.tables.schedules}
        SET state = 'scheduled', occurrence = ?, next_at = ?, retry_at = NULL, attempts = 0,
          last_error = ?, claim_owner = NULL, claim_until = NULL, updated_at = ? WHERE id = ?
      `,
        [occurrence, nextAt, message, at, schedule.id],
      );
      await scope.appendEvent({
        conversationId: schedule.conversationId,
        kind: 'schedule/failed',
        occurredAt: at,
        payload: {
          id: schedule.id,
          occurrence,
          message,
          attempts,
          retryAt: null,
          terminal: false,
          skipped: true,
          nextAt,
        },
      });
      return;
    }
    const terminal = explicitlyTerminal || exhausted;
    const retryAt = terminal
      ? null
      : new Date(
          new Date(at).getTime() +
            Math.min(60_000, 1_000 * 2 ** Math.min(attempts - 1, 6)),
        ).toISOString();
    await scope.run(
      `
      UPDATE ${host.tables.schedules}
      SET state = ?, retry_at = ?, attempts = ?, last_error = ?,
        claim_owner = NULL, claim_until = NULL, updated_at = ? WHERE id = ?
    `,
      [terminal ? 'failed' : 'scheduled', retryAt, attempts, message, at, schedule.id],
    );
    await scope.appendEvent({
      conversationId: schedule.conversationId,
      kind: 'schedule/failed',
      occurredAt: at,
      payload: { id: schedule.id, occurrence, message, attempts, retryAt, terminal },
    });
  });
}

/** Advance only the held occurrence; stale and cancelled attempts produce no settlement events. */
export async function settleFiring(
  host: AgentCompanionHost,
  firing: ClaimedFiring,
  lateByMs: number,
): Promise<void> {
  const { schedule, occurrence } = firing;
  const state = schedule.kind === 'every' ? 'scheduled' : 'completed';
  await host.transaction(schedule.conversationId, async (scope) => {
    const observedAt = firing.now();
    const at = observedAt.toISOString();
    const nextAt =
      schedule.kind === 'every' && schedule.intervalMs
        ? nextSlot(schedule, observedAt, schedule.intervalMs)
        : schedule.nextAt;

    const raw = await scope.get(
      `
      SELECT state, claim_owner, claim_until, occurrence, next_at
      FROM ${host.tables.schedules} WHERE id = ?
    `,
      [schedule.id],
    );
    if (!holdsClaim(raw, firing, at)) return;
    await scope.run(
      `
      UPDATE ${host.tables.schedules}
      SET state = ?, occurrence = ?, next_at = ?, updated_at = ?,
        claim_owner = NULL, claim_until = NULL, retry_at = NULL, attempts = 0, last_error = NULL
      WHERE id = ?
    `,
      [state, occurrence, nextAt, at, schedule.id],
    );
    if (lateByMs > 0) {
      await scope.appendEvent({
        conversationId: schedule.conversationId,
        kind: 'schedule/late',
        occurredAt: at,
        payload: { id: schedule.id, occurrence, lateByMs },
      });
    }
    await scope.appendEvent({
      conversationId: schedule.conversationId,
      kind: 'schedule/fired',
      occurredAt: at,
      payload: { id: schedule.id, occurrence, lateByMs, nextAt, state },
    });
  });
}

/** Recheck both eligibility and the selected occurrence inside the store's write transaction. */
export function claimSchedule(
  host: AgentCompanionHost,
  owner: string,
  schedule: AgentSchedule,
  now: () => Date,
): Promise<boolean> {
  return host.transaction(schedule.conversationId, async (scope) => {
    const observedAt = now();
    const at = observedAt.toISOString();
    const until = new Date(observedAt.getTime() + 60_000).toISOString();
    const raw = await scope.get(
      `
      SELECT occurrence, next_at, attempts FROM ${host.tables.schedules}
      WHERE id = ? AND state = 'scheduled' AND eligible_at <= ?
    `,
      [schedule.id, at],
    );
    if (raw === null || raw === undefined) return false;
    const row = z
      .object({
        occurrence: SqlIntegerSchema,
        next_at: z.string(),
        attempts: SqlIntegerSchema,
      })
      .parse(raw);
    if (row.attempts !== (schedule.attempts ?? 0)) return false;
    if (row.occurrence !== schedule.occurrence || row.next_at !== schedule.nextAt)
      return false;
    await scope.run(
      `
      UPDATE ${host.tables.schedules}
      SET claim_owner = ?, claim_until = ?, updated_at = ? WHERE id = ?
    `,
      [owner, until, at, schedule.id],
    );
    return true;
  });
}
