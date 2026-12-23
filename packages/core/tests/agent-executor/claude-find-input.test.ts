/**
 * Claude `findInput` regressions across both public drivers (`createClaudeCliDriver` and
 * `createClaudeSdkDriver`): full history past 64 MiB, user-only UUID matching, large image
 * turns (~7 MiB), empty lines, EOF without trailing LF, and fail-closed refusal on corrupt
 * or overlong lines when absence cannot be proven.
 */
import { describe, expect, test } from 'bun:test';
import {
  closeSync,
  mkdirSync,
  openSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { claudeTranscriptPath } from '../../src/agent-executor/claude/transcript';
import { createLocalStepDurability } from '../../src/durability/engine';
import { dispatchTurn } from '../../src/entrypoints/agent-executor';
import { createClaudeCliDriver } from '../../src/entrypoints/agent-executor/claude';
import { createClaudeSdkDriver } from '../../src/entrypoints/agent-executor/claude-sdk';
import { createMemoryAgentRuntimeStore } from '../../src/entrypoints/agent-runtime';
import { EffectUnresolvedError } from '../../src/entrypoints/tools';
import { ambientIn, inScratch } from '../support/engine-driver-harness';

function writeTranscript(
  root: string,
  cwd: string,
  sessionId: string,
  lines: string[],
): string {
  const path = claudeTranscriptPath({ home: root, cwd, sessionId });
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, lines.join('\n'));
  return path;
}

const unusedSdkQuery = () => {
  throw new Error('findInput must not start an SDK query');
};

describe('Claude findInput full user history', () => {
  test(
    'finds old and new user UUIDs past 64 MiB and ignores assistant UUID in the same transcript',
    () =>
      inScratch('claude-find-64m', async (root) => {
        const cwd = '/probe';
        const sessionId = 'session';
        const transcript = claudeTranscriptPath({ home: root, cwd, sessionId });
        mkdirSync(dirname(transcript), { recursive: true });
        const fd = openSync(transcript, 'w');
        try {
          writeSync(
            fd,
            `${JSON.stringify({ type: 'user', uuid: 'old', message: { content: 'hi' } })}\n`,
          );
          const pad = 'a'.repeat(1024 * 1024);
          const filler = `${JSON.stringify({ type: 'assistant', uuid: 'pad', message: { content: pad } })}\n`;
          for (let i = 0; i < 65; i += 1) writeSync(fd, filler);
          writeSync(
            fd,
            `${JSON.stringify({ type: 'user', uuid: 'new', message: { content: 'later' } })}\n`,
          );
          writeSync(
            fd,
            `${JSON.stringify({ type: 'assistant', uuid: 'assistant', message: { content: 'reply' } })}\n`,
          );
        } finally {
          closeSync(fd);
        }

        const cli = createClaudeCliDriver({ ambient: ambientIn(root) });
        const sdk = createClaudeSdkDriver({
          query: unusedSdkQuery,
          sdkVersion: '0.0.0-test',
        });
        for (const driver of [cli, sdk]) {
          const engine =
            driver.engine === 'claude-cli'
              ? ('claude-cli' as const)
              : ('claude-sdk' as const);
          const profile = { profileId: 'probe', engine, home: root };
          expect(
            await driver.findInput?.({
              profile,
              cwd,
              nativeThreadId: sessionId,
              clientId: 'old',
            }),
          ).toBe(true);
          expect(
            await driver.findInput?.({
              profile,
              cwd,
              nativeThreadId: sessionId,
              clientId: 'new',
            }),
          ).toBe(true);
          expect(
            await driver.findInput?.({
              profile,
              cwd,
              nativeThreadId: sessionId,
              clientId: 'assistant',
            }),
          ).toBe(false);
          expect(
            await driver.findInput?.({
              profile,
              cwd,
              nativeThreadId: sessionId,
              clientId: 'absent',
            }),
          ).toBe(false);
        }
      }),
    30_000,
  );

  test('accepts empty separator lines, CRLF, final record without LF, and ~7 MiB image user lines', () =>
    inScratch('claude-find-shapes', async (root) => {
      const cwd = '/probe';
      const sessionId = 'shapes';
      const bigBase64 = 'A'.repeat(7 * 1024 * 1024);
      writeTranscript(root, cwd, sessionId, [
        '',
        `${JSON.stringify({ type: 'user', uuid: 'img-user', message: { content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: bigBase64 } }] } })}\r`,
        '',
        JSON.stringify({
          type: 'user',
          uuid: 'tail-no-lf',
          message: { content: 'last' },
        }),
      ]);
      const sdk = createClaudeSdkDriver({
        query: unusedSdkQuery,
        sdkVersion: '0.0.0-test',
      });
      const profile = { profileId: 'p', engine: 'claude-sdk' as const, home: root };
      expect(
        await sdk.findInput?.({
          profile,
          cwd,
          nativeThreadId: sessionId,
          clientId: 'img-user',
        }),
      ).toBe(true);
      expect(
        await sdk.findInput?.({
          profile,
          cwd,
          nativeThreadId: sessionId,
          clientId: 'tail-no-lf',
        }),
      ).toBe(true);
      expect(
        await sdk.findInput?.({
          profile,
          cwd,
          nativeThreadId: sessionId,
          clientId: 'none',
        }),
      ).toBe(false);
    }));

  test(
    'missing transcript returns false, while corrupt JSON, user without uuid, or >16 MiB line refuses absence',
    () =>
      inScratch('claude-find-corrupt', async (root) => {
        const cwd = '/probe';
        const sdk = createClaudeSdkDriver({
          query: unusedSdkQuery,
          sdkVersion: '0.0.0-test',
        });
        const profile = { profileId: 'p', engine: 'claude-sdk' as const, home: root };

        // Missing file -> false
        expect(
          await sdk.findInput?.({
            profile,
            cwd,
            nativeThreadId: 'missing',
            clientId: 'any',
          }),
        ).toBe(false);

        // Corrupt JSON: match after corrupt still returns true, absent throws
        writeTranscript(root, cwd, 'corrupt', [
          '{"type":"user", broken',
          JSON.stringify({ type: 'user', uuid: 'present' }),
        ]);
        expect(
          await sdk.findInput?.({
            profile,
            cwd,
            nativeThreadId: 'corrupt',
            clientId: 'present',
          }),
        ).toBe(true);
        await expect(
          sdk.findInput?.({
            profile,
            cwd,
            nativeThreadId: 'corrupt',
            clientId: 'absent',
          }),
        ).rejects.toThrow(/could not prove absence/i);

        // User record without string uuid -> throws on absent
        writeTranscript(root, cwd, 'no-uuid', [
          JSON.stringify({ type: 'user', message: { content: 'no id' } }),
        ]);
        await expect(
          sdk.findInput?.({
            profile,
            cwd,
            nativeThreadId: 'no-uuid',
            clientId: 'absent',
          }),
        ).rejects.toThrow(/could not prove absence/i);

        // Overlong line (>16 MiB) -> match on another line returns true, absent throws
        const overlongPath = claudeTranscriptPath({
          home: root,
          cwd,
          sessionId: 'overlong',
        });
        mkdirSync(dirname(overlongPath), { recursive: true });
        const fd = openSync(overlongPath, 'w');
        try {
          writeSync(fd, '{"type":"assistant","pad":"');
          const mb = 'b'.repeat(1024 * 1024);
          for (let i = 0; i < 17; i += 1) writeSync(fd, mb);
          writeSync(fd, '"}\n');
          writeSync(fd, `${JSON.stringify({ type: 'user', uuid: 'after-overlong' })}\n`);
        } finally {
          closeSync(fd);
        }
        expect(
          await sdk.findInput?.({
            profile,
            cwd,
            nativeThreadId: 'overlong',
            clientId: 'after-overlong',
          }),
        ).toBe(true);
        await expect(
          sdk.findInput?.({
            profile,
            cwd,
            nativeThreadId: 'overlong',
            clientId: 'absent',
          }),
        ).rejects.toThrow(/16777216|record limit/i);

        // Multi-byte UTF-8 character straddling a 64 KiB read chunk boundary decodes cleanly
        const utf8Path = claudeTranscriptPath({
          home: root,
          cwd,
          sessionId: 'utf8-boundary',
        });
        mkdirSync(dirname(utf8Path), { recursive: true });
        const prefix = '{"type":"assistant","pad":"';
        const padBytes = 65_535 - Buffer.byteLength(prefix); // puts a 4-byte emoji right across byte 65536
        const utf8Line = `${prefix}${'x'.repeat(padBytes)}🚀"}\n${JSON.stringify({ type: 'user', uuid: 'after-utf8-split' })}\n`;
        writeFileSync(utf8Path, utf8Line);
        expect(
          await sdk.findInput?.({
            profile,
            cwd,
            nativeThreadId: 'utf8-boundary',
            clientId: 'after-utf8-split',
          }),
        ).toBe(true);

        // Invalid UTF-8 bytes fail closed when absent, while a later valid user record still returns true
        const badUtf8Path = claudeTranscriptPath({
          home: root,
          cwd,
          sessionId: 'bad-utf8',
        });
        mkdirSync(dirname(badUtf8Path), { recursive: true });
        writeFileSync(
          badUtf8Path,
          Buffer.concat([
            Buffer.from([0xff, 0xfe, 0x0a]),
            Buffer.from(`${JSON.stringify({ type: 'user', uuid: 'after-bad-utf8' })}\n`),
          ]),
        );
        expect(
          await sdk.findInput?.({
            profile,
            cwd,
            nativeThreadId: 'bad-utf8',
            clientId: 'after-bad-utf8',
          }),
        ).toBe(true);
        await expect(
          sdk.findInput?.({
            profile,
            cwd,
            nativeThreadId: 'bad-utf8',
            clientId: 'absent',
          }),
        ).rejects.toThrow(/UTF-8|corrupt|invalid/i);
      }),
    30_000,
  );

  test('dispatchTurn never resends startTurn when transcript absence is unproven or false after restart', () =>
    inScratch('claude-dispatch-no-resend', async (root) => {
      const cwd = '/probe';
      const sessionId = 'dispatch-s';
      writeTranscript(root, cwd, sessionId, ['{"broken":']);
      const sdk = createClaudeSdkDriver({
        query: unusedSdkQuery,
        sdkVersion: '0.0.0-test',
      });
      const profile = { profileId: 'p', engine: 'claude-sdk' as const, home: root };
      const store = createMemoryAgentRuntimeStore();
      // First attempt records intent, then crashes before completion.
      const beforeRestart = createLocalStepDurability({
        store,
        conversationId: 'conv-1',
        runId: 'run-1',
      });
      await expect(
        dispatchTurn({
          durability: beforeRestart,
          driver: sdk,
          session: {
            nativeThreadId: sessionId,
            async startTurn() {
              throw new Error('simulated crash mid-dispatch');
            },
            async close() {
              // no-op
            },
          },
          profile,
          cwd,
          turnId: 't1',
          input: [{ type: 'text', text: 'hello' }],
        }),
      ).rejects.toThrow(/simulated crash|unresolved/i);

      // Restarted executor reconciles against corrupt transcript -> EffectUnresolvedError, zero resend.
      const afterRestart = createLocalStepDurability({
        store,
        conversationId: 'conv-1',
        runId: 'run-1',
      });
      let started = 0;
      const outcome = await dispatchTurn({
        durability: afterRestart,
        driver: sdk,
        session: {
          nativeThreadId: sessionId,
          async startTurn() {
            started += 1;
            throw new Error('startTurn must not be called');
          },
          async close() {
            // no-op
          },
        },
        profile,
        cwd,
        turnId: 't1',
        input: [{ type: 'text', text: 'hello' }],
      }).catch((error: unknown) => error);
      expect(outcome).toBeInstanceOf(EffectUnresolvedError);
      expect(started).toBe(0);
    }));

  test('resolves symlinked cwd and symlinked ancestors via realpath while keeping missing paths deterministic and failing closed on symlink loops', () =>
    inScratch('claude-find-symlink', async (root) => {
      const home = join(root, 'home');
      const realDir = join(root, 'real-workspace');
      const nestedRealDir = join(realDir, 'nested');
      const symlinkDir = join(root, 'sym-workspace');
      const danglingLink = join(root, 'dangling-workspace');
      const loopA = join(root, 'loop-a');
      const loopB = join(root, 'loop-b');
      mkdirSync(nestedRealDir, { recursive: true });
      symlinkSync(realDir, symlinkDir);
      symlinkSync(join(root, 'does-not-exist-target'), danglingLink);
      symlinkSync(loopB, loopA);
      symlinkSync(loopA, loopB);

      // Write transcripts using raw realpath encoding (never calling claudeTranscriptPath)
      // so the test proves alignment with Claude CLI's own realpath layout rather than tautology.
      const canonicalReal = realpathSync(realDir);
      const canonicalNested = realpathSync(nestedRealDir);
      const writeRawTranscript = (
        canonicalCwd: string,
        sessionId: string,
        uuid: string,
      ) => {
        const encoded = canonicalCwd.replace(/[^A-Za-z0-9-]/g, '-');
        const transcript = join(home, 'projects', encoded, `${sessionId}.jsonl`);
        mkdirSync(dirname(transcript), { recursive: true });
        writeFileSync(
          transcript,
          `${JSON.stringify({ type: 'user', uuid, message: { content: 'hi' } })}\n`,
        );
        return transcript;
      };

      const rawRootTranscript = writeRawTranscript(canonicalReal, 'sym-session', 'u-sym');
      const rawNestedTranscript = writeRawTranscript(
        canonicalNested,
        'nested-session',
        'u-nested',
      );
      const rawDeletedLeafTranscript = writeRawTranscript(
        join(canonicalReal, 'deleted-worktree'),
        'deleted-leaf-session',
        'u-deleted',
      );

      expect(
        claudeTranscriptPath({ home, cwd: symlinkDir, sessionId: 'sym-session' }),
      ).toBe(rawRootTranscript);
      expect(
        claudeTranscriptPath({ home, cwd: `${symlinkDir}/`, sessionId: 'sym-session' }),
      ).toBe(rawRootTranscript);
      expect(
        claudeTranscriptPath({
          home,
          cwd: join(symlinkDir, 'nested'),
          sessionId: 'nested-session',
        }),
      ).toBe(rawNestedTranscript);
      expect(
        claudeTranscriptPath({
          home,
          cwd: join(symlinkDir, 'deleted-worktree'),
          sessionId: 'deleted-leaf-session',
        }),
      ).toBe(rawDeletedLeafTranscript);

      // Nonexistent cwd and dangling symlink do not throw and stay deterministic.
      const missingPath = claudeTranscriptPath({
        home,
        cwd: '/nonexistent-claude-cwd/project/',
        sessionId: 'missing-s',
      });
      expect(missingPath).toBe(
        join(home, 'projects', '-nonexistent-claude-cwd-project', 'missing-s.jsonl'),
      );
      expect(
        claudeTranscriptPath({ home, cwd: danglingLink, sessionId: 'dangling-s' }),
      ).toBe(
        join(
          home,
          'projects',
          join(realpathSync(root), 'dangling-workspace').replace(/[^A-Za-z0-9-]/g, '-'),
          'dangling-s.jsonl',
        ),
      );

      // Symlink loops (ELOOP) fail closed rather than falling back to a non-canonical path.
      let loopErr: unknown;
      try {
        claudeTranscriptPath({ home, cwd: loopA, sessionId: 'loop-s' });
      } catch (error) {
        loopErr = error;
      }
      expect(loopErr).toBeDefined();
      expect(Reflect.get(Object(loopErr), 'code')).toBe('ELOOP');

      const cli = createClaudeCliDriver({ ambient: ambientIn(root) });
      const openedOptions: Array<{ resume?: string; sessionId?: string }> = [];
      const sdk = createClaudeSdkDriver({
        query: ({ prompt, options }) => {
          openedOptions.push({
            ...(options?.resume !== undefined && { resume: options.resume }),
            ...(options?.sessionId !== undefined && { sessionId: options.sessionId }),
          });
          async function* run(): AsyncGenerator<unknown> {
            for await (const message of prompt) {
              yield {
                type: 'result',
                subtype: 'success',
                is_error: false,
                session_id: 'sym-session',
                result: 'ok',
                uuid: message.uuid,
              };
            }
          }
          const records = run();
          return {
            [Symbol.asyncIterator]: () => records,
            interrupt: async () => undefined,
          };
        },
        sdkVersion: '0.3.330',
        ambient: ambientIn(root),
      });

      for (const driver of [cli, sdk]) {
        const engine =
          driver.engine === 'claude-cli'
            ? ('claude-cli' as const)
            : ('claude-sdk' as const);
        const profile = { profileId: 'p-sym', engine, home };
        expect(
          await driver.findInput?.({
            profile,
            cwd: symlinkDir,
            nativeThreadId: 'sym-session',
            clientId: 'u-sym',
          }),
        ).toBe(true);
        expect(
          await driver.findInput?.({
            profile,
            cwd: symlinkDir,
            nativeThreadId: 'sym-session',
            clientId: 'u-absent',
          }),
        ).toBe(false);
        expect(
          await driver.findInput?.({
            profile,
            cwd: join(symlinkDir, 'nested'),
            nativeThreadId: 'nested-session',
            clientId: 'u-nested',
          }),
        ).toBe(true);
        expect(
          await driver.findInput?.({
            profile,
            cwd: join(symlinkDir, 'deleted-worktree'),
            nativeThreadId: 'deleted-leaf-session',
            clientId: 'u-deleted',
          }),
        ).toBe(true);
      }

      // Opening an existing session through a symlinked cwd must detect the canonical transcript
      // and pass `resume` rather than starting a fresh `sessionId`.
      const session = await sdk.open({
        profile: { profileId: 'p-sym', engine: 'claude-sdk', home },
        cwd: symlinkDir,
        nativeThreadId: 'sym-session',
      });
      try {
        const turn = await session.startTurn({
          turnId: 't-sym',
          clientId: crypto.randomUUID(),
          input: [{ type: 'text', text: 'hi' }],
        });
        for await (const _ of turn.deltas) {
          // Drain turn so query opens with resume.
        }
        expect(openedOptions).toEqual([{ resume: 'sym-session' }]);
      } finally {
        await session.close();
      }
    }));

  test('reconciles mid-turn folded queued_command attachment source_uuid and coalesced user mergedSendUuids across claude-sdk and claude-cli while failing closed on malformed fields', () =>
    inScratch('claude-find-steered', async (root) => {
      const cwd = '/probe';
      const sessionId = 'steered-session';
      const initUuid = '11111111-1111-4111-8111-111111111111';
      const foldedSteerUuid = '22222222-2222-4222-8222-222222222222';
      const foldedAttachmentUuid = '33333333-3333-4333-8333-333333333333';
      const reminderAttachmentUuid = '44444444-4444-4444-8444-444444444444';
      const coalescedFirstUuid = '55555555-5555-4555-8555-555555555555';
      const coalescedSecondUuid = '66666666-6666-4666-8666-666666666666';

      writeTranscript(root, cwd, sessionId, [
        JSON.stringify({
          type: 'user',
          uuid: initUuid,
          message: { role: 'user', content: 'init' },
        }),
        JSON.stringify({
          type: 'attachment',
          uuid: foldedAttachmentUuid,
          attachment: {
            type: 'queued_command',
            prompt: 'folded steer',
            source_uuid: foldedSteerUuid,
            commandMode: 'prompt',
          },
        }),
        JSON.stringify({
          type: 'attachment',
          uuid: reminderAttachmentUuid,
          attachment: {
            type: 'total_tokens_reminder',
            text: '<total_tokens>1000</total_tokens>',
          },
        }),
        JSON.stringify({
          type: 'attachment',
          uuid: '77777777-7777-4777-8777-777777777777',
          attachment: {
            type: 'queued_command',
            prompt: 'local slash command without source_uuid',
          },
        }),
        JSON.stringify({
          type: 'user',
          uuid: coalescedSecondUuid,
          mergedSendUuids: [coalescedFirstUuid],
          message: { role: 'user', content: 'steer 1\nsteer 2' },
        }),
      ]);

      const cli = createClaudeCliDriver({ ambient: ambientIn(root) });
      const sdk = createClaudeSdkDriver({ query: unusedSdkQuery, sdkVersion: '0.3.353' });
      for (const driver of [cli, sdk]) {
        const engine =
          driver.engine === 'claude-cli'
            ? ('claude-cli' as const)
            : ('claude-sdk' as const);
        const profile = { profileId: 'p', engine, home: root };
        const find = (clientId: string) =>
          driver.findInput?.({ profile, cwd, nativeThreadId: sessionId, clientId });

        expect(await find(initUuid)).toBe(true);
        expect(await find(foldedSteerUuid)).toBe(true);
        expect(await find(coalescedFirstUuid)).toBe(true);
        expect(await find(coalescedSecondUuid)).toBe(true);
        // Negative controls: wrapper attachment UUIDs and non-queued_command reminders never match.
        expect(await find(foldedAttachmentUuid)).toBe(false);
        expect(await find(reminderAttachmentUuid)).toBe(false);
        expect(await find('99999999-9999-4999-8999-999999999999')).toBe(false);
      }

      // Fail-closed negative controls: malformed mergedSendUuids or non-string source_uuid refuse absence.
      writeTranscript(root, cwd, 'bad-merged', [
        JSON.stringify({
          type: 'user',
          uuid: initUuid,
          mergedSendUuids: [123],
          message: { role: 'user', content: 'x' },
        }),
      ]);
      await expect(
        sdk.findInput?.({
          profile: { profileId: 'p', engine: 'claude-sdk', home: root },
          cwd,
          nativeThreadId: 'bad-merged',
          clientId: '99999999-9999-4999-8999-999999999999',
        }),
      ).rejects.toThrow(/could not prove absence/i);

      writeTranscript(root, cwd, 'bad-source-uuid', [
        JSON.stringify({
          type: 'attachment',
          uuid: foldedAttachmentUuid,
          attachment: { type: 'queued_command', source_uuid: 42 },
        }),
      ]);
      await expect(
        sdk.findInput?.({
          profile: { profileId: 'p', engine: 'claude-sdk', home: root },
          cwd,
          nativeThreadId: 'bad-source-uuid',
          clientId: '99999999-9999-4999-8999-999999999999',
        }),
      ).rejects.toThrow(/could not prove absence/i);
    }));
});
