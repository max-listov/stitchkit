import { afterEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { PassThrough } from 'node:stream';
import { z } from 'zod';
import {
  readSecret,
  readSecretFile,
  type SecretInputStream,
} from '../src/entrypoints/cli';
import { AppError } from '../src/entrypoints/contract';
import { shaped } from './support/narrow';
import { reapAfterEachTest, trackProcess } from './support/process-reaper';

reapAfterEachTest();

const tempDirs: string[] = [];
function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'sk-cli-secret-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

function createFakeTty(initialRaw = false): SecretInputStream & {
  rawHistory: boolean[];
  emitChunk(chunk: Uint8Array | string): void;
  destroy(): void;
} {
  const rawHistory: boolean[] = [];
  const stream = Object.assign(new PassThrough(), {
    isTTY: true,
    isRaw: initialRaw,
    rawHistory,
    setRawMode(mode: boolean) {
      stream.isRaw = mode;
      rawHistory.push(mode);
    },
    emitChunk(chunk: Uint8Array | string) {
      stream.write(chunk);
    },
  });
  return stream;
}

describe('readSecret and readSecretFile', () => {
  test('real PTY: hides typed secret from terminal output and restores ECHO/ICANON after Ctrl-C', async () => {
    const cliEntry = resolve(import.meta.dir, '../src/entrypoints/cli.ts');
    const dir = makeTempDir();
    const resultFile = join(dir, 'result.json');
    const pyScript = `
import os, pty, select, subprocess, sys, termios, time, json

mode = sys.argv[1]
entry = sys.argv[2]
out_path = sys.argv[3]
master, slave = pty.openpty()
before = termios.tcgetattr(slave)
code = f"""
import {{ writeFileSync }} from 'node:fs';
import {{ readSecret }} from {json.dumps(entry)};
try {{
  const value = await readSecret({{ prompt: 'Token: ' }});
  writeFileSync({json.dumps(out_path)}, JSON.stringify({{ ok: true, value }}));
}} catch (err) {{
  writeFileSync({json.dumps(out_path)}, JSON.stringify({{ ok: false, code: err?.code ?? String(err) }}));
}}
"""
proc = subprocess.Popen(
    ['bun', '-e', code],
    stdin=slave,
    stdout=slave,
    stderr=slave,
    close_fds=True,
)
captured = bytearray()
deadline = time.time() + 10
sent = False
while time.time() < deadline:
    r, _, _ = select.select([master], [], [], 0.05)
    if r:
        try:
            chunk = os.read(master, 4096)
            if not chunk:
                break
            captured.extend(chunk)
        except OSError:
            break
    if not sent and b'Token: ' in captured:
        sent = True
        if mode == 'ok':
            os.write(master, b'my-secrX\\x7fet-42\\r')
        else:
            os.write(master, b'partial\\x03')
    if proc.poll() is not None:
        while True:
            r2, _, _ = select.select([master], [], [], 0.05)
            if not r2:
                break
            try:
                chunk = os.read(master, 4096)
                if not chunk:
                    break
                captured.extend(chunk)
            except OSError:
                break
        break
proc.wait(timeout=5)
after = termios.tcgetattr(slave)
os.close(master)
os.close(slave)
echo_restored = bool(after[3] & termios.ECHO) == bool(before[3] & termios.ECHO)
icanon_restored = bool(after[3] & termios.ICANON) == bool(before[3] & termios.ICANON)
print(json.dumps({
    'exit': proc.returncode,
    'pty': captured.decode('utf-8', 'replace'),
    'echo_restored': echo_restored,
    'icanon_restored': icanon_restored,
}))
`;

    // Case 1: secret entry with Backspace, never echoed to PTY
    const okProc = Bun.spawn(['python3', '-c', pyScript, 'ok', cliEntry, resultFile], {
      stdout: 'pipe',
      stderr: 'pipe',
    });
    trackProcess(okProc.pid);
    const okStdout = await new Response(okProc.stdout).text();
    const okExit = await okProc.exited;
    expect(okExit).toBe(0);
    const okMeta = shaped(
      JSON.parse(okStdout.trim()),
      z.looseObject({
        exit: z.number(),
        pty: z.string(),
        echo_restored: z.boolean(),
        icanon_restored: z.boolean(),
      }),
    );
    expect(okMeta.exit).toBe(0);
    expect(okMeta.pty).toContain('Token: ');
    expect(okMeta.pty).not.toContain('my-secret-42');
    expect(okMeta.pty).not.toContain('secr');
    expect(okMeta.echo_restored).toBe(true);
    expect(okMeta.icanon_restored).toBe(true);
    const okStored = shaped(
      JSON.parse(await Bun.file(resultFile).text()),
      z.looseObject({ ok: z.boolean(), value: z.string() }),
    );
    expect(okStored).toEqual({ ok: true, value: 'my-secret-42' });

    // Case 2: Ctrl-C cancels with REQUEST_ABORTED and restores ECHO + ICANON
    const abortFile = join(dir, 'abort.json');
    const abortProc = Bun.spawn(
      ['python3', '-c', pyScript, 'abort', cliEntry, abortFile],
      {
        stdout: 'pipe',
        stderr: 'pipe',
      },
    );
    trackProcess(abortProc.pid);
    const abortStdout = await new Response(abortProc.stdout).text();
    const abortExit = await abortProc.exited;
    expect(abortExit).toBe(0);
    const abortMeta = shaped(
      JSON.parse(abortStdout.trim()),
      z.looseObject({
        pty: z.string(),
        echo_restored: z.boolean(),
        icanon_restored: z.boolean(),
      }),
    );
    expect(abortMeta.pty).not.toContain('partial');
    expect(abortMeta.echo_restored).toBe(true);
    expect(abortMeta.icanon_restored).toBe(true);
    const abortStored = shaped(
      JSON.parse(await Bun.file(abortFile).text()),
      z.looseObject({ ok: z.boolean(), code: z.string() }),
    );
    expect(abortStored).toEqual({ ok: false, code: 'REQUEST_ABORTED' });
  });

  test('TTY handles UTF-8 backspace, ANSI arrows, signal abort, maxBytes, empty input, and missing setRawMode', async () => {
    const tty = createFakeTty(false);
    let stderr = '';
    const reading = readSecret({
      prompt: 'Key: ',
      input: tty,
      output: (t) => {
        stderr += t;
      },
    });
    // Send multi-byte UTF-8 char 'Ž', backspace it, send CSI arrow sequence, finish with Enter
    tty.emitChunk(Buffer.from('aŽ\x7f\x1b[Ab\x1b[D\r', 'utf8'));
    expect(await reading).toBe('ab');
    expect(stderr).toBe('Key: \n');
    expect(tty.rawHistory).toEqual([true, false]);

    // Signal abort restores initial raw state
    const ttyAbort = createFakeTty(true);
    const controller = new AbortController();
    const pAbort = readSecret({
      input: ttyAbort,
      output: () => undefined,
      signal: controller.signal,
    });
    controller.abort();
    await expect(pAbort).rejects.toMatchObject({ code: 'REQUEST_ABORTED', status: 499 });
    expect(ttyAbort.isRaw).toBe(true);

    // Oversized TTY input fails immediately
    const ttyBig = createFakeTty(false);
    const pBig = readSecret({ input: ttyBig, output: () => undefined, maxBytes: 4 });
    ttyBig.emitChunk('12345');
    await expect(pBig).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    expect(ttyBig.isRaw).toBe(false);

    // Fail closed if TTY lacks setRawMode
    const brokenTty: SecretInputStream = new PassThrough();
    brokenTty.isTTY = true;
    await expect(
      readSecret({ input: brokenTty, output: () => undefined }),
    ).rejects.toMatchObject({
      code: 'BAD_REQUEST',
    });
  });

  test('piped stdin waits past 300ms without probing, strips trailing CRLF, and enforces maxBytes and non-empty', async () => {
    const pipe = Object.assign(new PassThrough(), { isTTY: false });
    let promptWritten = '';
    const promise = readSecret({
      prompt: 'Must not print on pipe: ',
      input: pipe,
      output: (t) => {
        promptWritten += t;
      },
    });
    setTimeout(() => {
      pipe.end('slow-pipe-secret\r\n');
    }, 310);
    expect(await promise).toBe('slow-pipe-secret');
    expect(promptWritten).toBe('');

    // Oversized piped input fails while streaming
    const bigPipe = Object.assign(new PassThrough(), { isTTY: false });
    const pBig = readSecret({ input: bigPipe, maxBytes: 5 });
    bigPipe.write('1234567890');
    await expect(pBig).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });

    // Empty piped input fails
    const emptyPipe = Object.assign(new PassThrough(), { isTTY: false });
    const pEmpty = readSecret({ input: emptyPipe });
    emptyPipe.end('\n');
    await expect(pEmpty).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
  });

  test('readSecretFile accepts 0600, refuses 0644 with chmod 600 hint, refuses symlinks, FIFOs, missing, empty, and oversized files', () => {
    const dir = makeTempDir();
    const okPath = join(dir, 'ok.key');
    writeFileSync(okPath, 'file-secret-value\n', { mode: 0o600 });
    chmodSync(okPath, 0o600);
    expect(readSecretFile(okPath)).toBe('file-secret-value');

    // Negative control: 0644 refused with FORBIDDEN and chmod 600 hint
    const widePath = join(dir, 'wide.key');
    writeFileSync(widePath, 'exposed-secret\n', { mode: 0o644 });
    chmodSync(widePath, 0o644);
    let wideErr: unknown;
    try {
      readSecretFile(widePath);
    } catch (err) {
      wideErr = err;
    }
    expect(AppError.is(wideErr)).toBe(true);
    if (AppError.is(wideErr)) {
      expect(wideErr.code).toBe('FORBIDDEN');
      expect(wideErr.status).toBe(403);
      expect(wideErr.hint).toContain('chmod 600');
    }

    // Symlink refused
    const linkPath = join(dir, 'link.key');
    symlinkSync(okPath, linkPath);
    expect(() => readSecretFile(linkPath)).toThrow();
    try {
      readSecretFile(linkPath);
    } catch (err) {
      expect(AppError.is(err) && err.code).toBe('FILE_NOT_REGULAR');
    }

    // Named pipe (FIFO) refused without hanging
    const fifoPath = join(dir, 'pipe.key');
    const mkfifo = spawnSync('mkfifo', ['-m', '600', fifoPath]);
    expect(mkfifo.status).toBe(0);
    try {
      readSecretFile(fifoPath);
      throw new Error('expected FIFO refusal');
    } catch (err) {
      expect(AppError.is(err) && err.code).toBe('FILE_NOT_REGULAR');
    }

    // Missing file -> NOT_FOUND
    try {
      readSecretFile(join(dir, 'missing.key'));
      throw new Error('expected NOT_FOUND');
    } catch (err) {
      expect(AppError.is(err) && err.code).toBe('NOT_FOUND');
    }

    // Empty and oversized files -> VALIDATION_ERROR
    const emptyPath = join(dir, 'empty.key');
    writeFileSync(emptyPath, '\n', { mode: 0o600 });
    chmodSync(emptyPath, 0o600);
    try {
      readSecretFile(emptyPath);
      throw new Error('expected empty refusal');
    } catch (err) {
      expect(AppError.is(err) && err.code).toBe('VALIDATION_ERROR');
    }

    expect(() => readSecretFile(okPath, { maxBytes: 4 })).toThrow();
    expect(() => readSecretFile(okPath, { maxBytes: 0 })).toThrow(TypeError);
  });

  test('regression: TTY handles SS3, OSC, Esc+Ctrl-C, Esc+Enter, invalid UTF-8, stream close, and throwing output sink', async () => {
    // SS3 (F1 / application cursor) & OSC (window title) are ignored without leaking bytes into the secret.
    const ttyEsc = createFakeTty(false);
    const pEsc = readSecret({ input: ttyEsc, output: () => undefined });
    ttyEsc.emitChunk('s\x1bOA\x1bOPe\x1b]0;title\x07c\x1b]0;st\x1b\\r\x1b\r');
    expect(await pEsc).toBe('secr');
    expect(ttyEsc.isRaw).toBe(false);

    // Esc immediately followed by Ctrl-C still aborts instead of being swallowed.
    const ttyCtrlC = createFakeTty(false);
    const pCtrlC = readSecret({ input: ttyCtrlC, output: () => undefined });
    ttyCtrlC.emitChunk('abc\x1b\x03');
    await expect(pCtrlC).rejects.toMatchObject({ code: 'REQUEST_ABORTED' });
    expect(ttyCtrlC.isRaw).toBe(false);

    // Invalid UTF-8 bytes in TTY reject with VALIDATION_ERROR and restore raw mode.
    const ttyBadUtf8 = createFakeTty(false);
    const pBadUtf8 = readSecret({ input: ttyBadUtf8, output: () => undefined });
    ttyBadUtf8.emitChunk(new Uint8Array([0xff, 0xfe]));
    await expect(pBadUtf8).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
    expect(ttyBadUtf8.isRaw).toBe(false);

    // Stream 'close' without 'end' rejects cleanly instead of hanging.
    const ttyClose = createFakeTty(false);
    const pClose = readSecret({ input: ttyClose, output: () => undefined });
    ttyClose.destroy();
    await expect(pClose).rejects.toMatchObject({ code: 'REQUEST_ABORTED' });
    expect(ttyClose.isRaw).toBe(false);

    // Throwing output callback never breaks settlement or raw-mode teardown.
    const ttyThrowOut = createFakeTty(false);
    const pThrowOut = readSecret({
      prompt: 'Token: ',
      input: ttyThrowOut,
      output: () => {
        throw new Error('EPIPE');
      },
    });
    ttyThrowOut.emitChunk('ok-token\r');
    expect(await pThrowOut).toBe('ok-token');
    expect(ttyThrowOut.isRaw).toBe(false);
  });
});
