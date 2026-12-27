/** What the person at the terminal reads when macOS, launchd or systemd refuses. */
import { describe, expect, test } from 'bun:test';
import { z } from 'zod';
import { createCli, defineCliCommand } from '../src/entrypoints/cli';
import { AppError } from '../src/entrypoints/contract';
import {
  explainHostRefusal,
  LaunchdJobError,
  SystemdUnitError,
} from '../src/entrypoints/service-host';
import { MacosAppError, MacosCodesignError } from '../src/entrypoints/service-host/macos';

const refusal = (error: unknown, hints = {}) =>
  explainHostRefusal(() => Promise.reject(error), hints).then(
    () => expect.unreachable(),
    (told: unknown) =>
      AppError.is(told) ? { ...told.toJSON(), status: told.status } : told,
  );

describe('a refusal of the system', () => {
  test('is told with its words and the next step of the product', async () => {
    const hints = { NOT_INSTALLED: 'Run: home install' };
    for (const Refusal of [MacosAppError, SystemdUnitError])
      expect(
        await refusal(new Refusal('NOT_INSTALLED', 'There is no service'), hints),
      ).toEqual({
        status: 409,
        error: {
          ...{ code: 'NOT_INSTALLED', message: 'There is no service' },
          ...{ details: { message: 'There is no service' }, hint: 'Run: home install' },
        },
      });
  });

  test('is every error a call of a service or an app fails with', async () => {
    const unsigned = new MacosCodesignError('VERIFICATION_FAILED', 'It is not signed');
    const broken = new LaunchdJobError('COMMAND_FAILED', 'launchctl failed');
    expect([await refusal(unsigned), await refusal(broken)]).toMatchObject([
      {
        status: 409,
        error: { code: 'VERIFICATION_FAILED', message: 'It is not signed' },
      },
      { status: 500, error: { code: 'COMMAND_FAILED' } },
    ]);
  });

  test('says whether the earlier service runs again, and whose the other one is', async () => {
    const failed = [
      new MacosAppError('NOT_READY', 'It did not answer', { earlierIsBack: true }),
      new SystemdUnitError('NOT_READY', 'It did not answer', { rolledBack: true }),
    ];
    for (const error of failed)
      expect(await refusal(error)).toMatchObject({
        ...{ status: 503, error: { details: { earlierIsBack: true } } },
      });
    expect(
      await refusal(new MacosAppError('FOREIGN_OWNER', 'Another', { owner: '/x/home' })),
    ).toMatchObject({ error: { details: { owner: '/x/home' } } });
    expect(await refusal(new SystemdUnitError('NOT_READY', 'It ended'))).toMatchObject({
      error: { details: { message: 'It ended' } },
    });
  });

  test('is all that is told: another error stays as it is', async () => {
    const mistake = new TypeError('undefined is not a function');
    expect(await refusal(mistake)).toBe(mistake);
    const own = new AppError('OWN', { message: 'Mine' });
    expect(await refusal(own)).toMatchObject({ error: { code: 'OWN' } });
    expect(await explainHostRefusal(async () => 'done')).toBe('done');
  });

  test('is read in the terminal, where the CLI hides an error it does not know', async () => {
    const said: string[] = [];
    const run = (work: () => Promise<void>) =>
      createCli({
        name: 'home',
        version: '1.0.0',
        commands: [
          defineCliCommand({
            name: 'start',
            description: 'Start it.',
            input: z.object({}),
            handler: work,
          }),
        ],
        argv: ['start'],
        stderr: (text) => {
          said.push(text);
        },
        exit: (code) => expect(code).not.toBe(0),
      });
    const start = () =>
      Promise.reject<void>(new MacosAppError('NOT_INSTALLED', 'There is no service'));
    await run(start);
    const explained = [said.splice(0).join('')];
    await run(() => explainHostRefusal(start, { NOT_INSTALLED: 'Run: home install' }));
    explained.push(said.join(''));
    expect(explained[0]).not.toContain('There is no service');
    expect(explained[1]).toContain('There is no service');
    expect(explained[1]).toContain('Run: home install');
  });
});
