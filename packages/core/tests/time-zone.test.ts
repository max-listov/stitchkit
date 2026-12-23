import { describe, expect, test } from 'bun:test';
import { z } from 'zod';
import { AgentScheduleSchema } from '../src/agent-runtime/stores/schedule-contract';
import { newSchedule } from '../src/agent-runtime/stores/schedule-records';
import {
  canonicalizeIanaTimeZone,
  DEFAULT_TIME_ZONE,
  type IanaTimeZone,
  IanaTimeZoneSchema,
} from '../src/entrypoints/contract';
import { defineDeadlinePolicy } from '../src/entrypoints/primitives';
import { XlsxWorkbookSchema } from '../src/xlsx/schema';

describe('IANA time-zone schema and canonicalizer', () => {
  test('accepts every Intl.supportedValuesOf("timeZone") entry and customer positive cases', () => {
    expect(DEFAULT_TIME_ZONE).toBe('UTC');
    for (const tz of [
      'Asia/Kuala_Lumpur',
      'UTC',
      'America/Argentina/Buenos_Aires',
      'Etc/GMT+8',
    ]) {
      expect(IanaTimeZoneSchema.safeParse(tz).success).toBe(true);
      expect(canonicalizeIanaTimeZone(tz)).toBeTruthy();
    }

    const supported = Intl.supportedValuesOf('timeZone');
    expect(supported.length).toBeGreaterThan(300);
    const failed = supported.filter((tz) => !IanaTimeZoneSchema.safeParse(tz).success);
    expect(failed).toEqual([]);
  });

  test('rejects invalid form, empty string, whitespace padding, >64 chars, 4 segments, and bare UTC offsets', () => {
    for (const bad of [
      '',
      'not a zone!',
      ' UTC ',
      'UTC ',
      ' UTC',
      '+08:00',
      '-05:00',
      '123/456',
      'A/B/C/D',
      'America/'.concat('a'.repeat(60)),
      'Asia//Kuala_Lumpur',
    ]) {
      expect(IanaTimeZoneSchema.safeParse(bad).success).toBe(false);
      expect(canonicalizeIanaTimeZone(bad)).toBeNull();
    }
  });

  test('separates form check from Intl existence and returns canonical spelling', () => {
    // Unknown zone with valid syntax passes schema (client/offline safe) and fails server canonicalizer
    expect(IanaTimeZoneSchema.safeParse('Mars/Olympus').success).toBe(true);
    expect(canonicalizeIanaTimeZone('Mars/Olympus')).toBeNull();

    // Case-insensitive valid zone resolves to canonical IANA spelling
    const canonical: IanaTimeZone | null = canonicalizeIanaTimeZone('asia/kuala_lumpur');
    expect(canonical).toBe('Asia/Kuala_Lumpur');
    expect(canonicalizeIanaTimeZone('utc')).toBe('UTC');
  });

  test('serializes cleanly to JSON Schema without $ref', () => {
    const jsonSchema = z.toJSONSchema(IanaTimeZoneSchema, {
      io: 'output',
      unrepresentable: 'throw',
    });
    expect(jsonSchema.type).toBe('string');
    expect(jsonSchema.maxLength).toBe(64);
    expect('$ref' in jsonSchema).toBe(false);
  });

  test('internal consumers (defineDeadlinePolicy, schedules, xlsx) share the canonical validator', () => {
    // defineDeadlinePolicy canonicalizes and rejects +08:00 / unknown zones with RangeError
    const policy = defineDeadlinePolicy({
      boundary: 'calendar-day',
      timeZone: 'asia/kuala_lumpur',
      warningDays: 3,
      categories: { onTrack: 'ok', warning: 'warn', overdue: 'late' },
    });
    expect(policy.definition.timeZone).toBe('Asia/Kuala_Lumpur');
    expect(() =>
      defineDeadlinePolicy({
        boundary: 'calendar-day',
        timeZone: '+08:00',
        warningDays: 3,
        categories: { onTrack: 'ok', warning: 'warn', overdue: 'late' },
      }),
    ).toThrow(RangeError);
    expect(() =>
      defineDeadlinePolicy({
        boundary: 'calendar-day',
        timeZone: 'Mars/Olympus',
        warningDays: 3,
        categories: { onTrack: 'ok', warning: 'warn', overdue: 'late' },
      }),
    ).toThrow(RangeError);

    // Schedules: contract schema is form-only (accepts Mars/Olympus, rejects +08:00),
    // newSchedule canonicalizes and rejects unknown/empty/offset zones with TypeError
    expect(
      AgentScheduleSchema.safeParse({
        id: 's1',
        conversationId: 'c1',
        kind: 'every',
        nextAt: '2026-12-04T00:00:00.000Z',
        intervalMs: 60_000,
        timeZone: 'Mars/Olympus',
        input: {},
        state: 'scheduled',
        occurrence: 0,
        createdAt: '2026-12-04T00:00:00.000Z',
        updatedAt: '2026-12-04T00:00:00.000Z',
      }).success,
    ).toBe(true);
    const created = newSchedule(
      {
        conversationId: 'c1',
        input: { ping: true },
        everyMs: 60_000,
        timeZone: 'asia/kuala_lumpur',
      },
      new Date('2026-12-04T00:00:00.000Z'),
    );
    expect(created.timeZone).toBe('Asia/Kuala_Lumpur');
    expect(() =>
      newSchedule(
        { conversationId: 'c1', input: {}, afterMs: 1_000, timeZone: '' },
        new Date('2026-12-04T00:00:00.000Z'),
      ),
    ).toThrow(TypeError);
    expect(() =>
      newSchedule(
        { conversationId: 'c1', input: {}, everyMs: 60_000, timeZone: '+08:00' },
        new Date('2026-12-04T00:00:00.000Z'),
      ),
    ).toThrow(TypeError);

    // xlsx rejects both Mars/Olympus and +08:00, accepts valid IANA zones
    const baseSheet = (timeZone: string) => ({
      sheets: [
        {
          name: 'Events',
          columns: [{ key: 'at', header: 'At', type: 'datetime' as const, timeZone }],
          rows: [],
        },
      ],
    });
    expect(XlsxWorkbookSchema.safeParse(baseSheet('Asia/Kuala_Lumpur')).success).toBe(
      true,
    );
    expect(XlsxWorkbookSchema.safeParse(baseSheet('Mars/Olympus')).success).toBe(false);
    expect(XlsxWorkbookSchema.safeParse(baseSheet('+08:00')).success).toBe(false);
  });
});
