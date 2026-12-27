import { describe, expect, test } from 'bun:test';
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createTelegramLocalFiles,
  downloadTelegramBotFile,
  TelegramFileDownloadError,
} from '../src/entrypoints/telegram';
import { instanceOf } from './support/narrow';

async function startServer(
  handler: (req: IncomingMessage, res: ServerResponse) => void,
): Promise<{ url: string; close(): Promise<void> }> {
  const server = createServer(handler);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const addr = server.address();
  if (addr === null || typeof addr === 'string') throw new Error('Expected TCP address');
  const bound: AddressInfo = addr;
  return {
    url: `http://127.0.0.1:${bound.port}`,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

describe('downloadTelegramBotFile', () => {
  test('calls getFile and downloads bytes over HTTP while enforcing maxBytes on file_size, Content-Length, and stream', async () => {
    const token = '700400:SECRET_DOWNLOAD_TOKEN_1234567890';
    const payload = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);

    const server = await startServer((req, res) => {
      if (req.url === `/bot${token}/getFile`) {
        const chunks: Buffer[] = [];
        req.on('data', (c: Buffer) => chunks.push(c));
        req.on('end', () => {
          const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          if (parsed.file_id === 'ok') {
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(
              JSON.stringify({
                ok: true,
                result: {
                  file_id: 'ok',
                  file_unique_id: 'uniq-ok',
                  file_size: payload.byteLength,
                  file_path: 'photos/pic.jpg',
                },
              }),
            );
            return;
          }
          if (parsed.file_id === 'oversized-meta') {
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(
              JSON.stringify({
                ok: true,
                result: {
                  file_id: 'oversized-meta',
                  file_size: 999,
                  file_path: 'photos/big.jpg',
                },
              }),
            );
            return;
          }
          if (parsed.file_id === 'oversized-cl') {
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(
              JSON.stringify({
                ok: true,
                result: { file_id: 'oversized-cl', file_path: 'photos/cl.jpg' },
              }),
            );
            return;
          }
          if (parsed.file_id === 'oversized-stream') {
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(
              JSON.stringify({
                ok: true,
                result: { file_id: 'oversized-stream', file_path: 'photos/stream.jpg' },
              }),
            );
            return;
          }
          if (parsed.file_id === 'redirect') {
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(
              JSON.stringify({
                ok: true,
                result: { file_id: 'redirect', file_path: 'photos/redir.jpg' },
              }),
            );
            return;
          }
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: true, result: { file_id: 'no-path' } }));
        });
        return;
      }

      if (req.url === `/file/bot${token}/photos/pic.jpg`) {
        res.writeHead(200, {
          'content-type': 'application/octet-stream',
          'content-length': payload.byteLength,
        });
        res.end(payload);
        return;
      }
      if (req.url === `/file/bot${token}/photos/cl.jpg`) {
        res.writeHead(200, { 'content-length': 500 });
        res.end(new Uint8Array(500));
        return;
      }
      if (req.url === `/file/bot${token}/photos/stream.jpg`) {
        // Chunked response without Content-Length exceeding maxBytes.
        res.writeHead(200, { 'content-type': 'application/octet-stream' });
        res.write(new Uint8Array(10));
        res.end(new Uint8Array(10));
        return;
      }
      if (req.url === `/file/bot${token}/photos/redir.jpg`) {
        res.writeHead(302, { location: 'https://evil.example.test/steal' });
        res.end();
        return;
      }
      res.writeHead(404);
      res.end();
    });

    try {
      const downloaded = await downloadTelegramBotFile({
        token,
        fileId: 'ok',
        apiRoot: server.url,
        maxBytes: 16,
        signal: new AbortController().signal,
      });
      expect(downloaded.source).toBe('http');
      expect(downloaded.fileId).toBe('ok');
      expect(downloaded.fileUniqueId).toBe('uniq-ok');
      expect(downloaded.filePath).toBe('photos/pic.jpg');
      expect(downloaded.bytes).toEqual(payload);

      for (const fileId of ['oversized-meta', 'oversized-cl', 'oversized-stream']) {
        let caught: unknown;
        try {
          await downloadTelegramBotFile({
            token,
            fileId,
            apiRoot: server.url,
            maxBytes: 16,
          });
        } catch (error) {
          caught = error;
        }
        const err = instanceOf(caught, TelegramFileDownloadError);
        expect(err.reason).toBe('too-large');
        expect(err.maxBytes).toBe(16);
      }

      let caughtRedir: unknown;
      try {
        await downloadTelegramBotFile({
          token,
          fileId: 'redirect',
          apiRoot: server.url,
        });
      } catch (error) {
        caughtRedir = error;
      }
      expect(instanceOf(caughtRedir, TelegramFileDownloadError).reason).toBe(
        'redirect-refused',
      );

      let caughtMissingPath: unknown;
      try {
        await downloadTelegramBotFile({
          token,
          fileId: 'no-path',
          apiRoot: server.url,
        });
      } catch (error) {
        caughtMissingPath = error;
      }
      expect(instanceOf(caughtMissingPath, TelegramFileDownloadError).reason).toBe(
        'missing-file-path',
      );
    } finally {
      await server.close();
    }
  });

  test('reads from createTelegramLocalFiles when configured, supports removeAfterRead, and enforces maxBytes on disk', async () => {
    const token = '700401:LOCAL_FILE_TOKEN_9876543210';
    const root = await mkdtemp(join(tmpdir(), 'stitchkit-tg-download-'));
    try {
      const botDir = join(root, token, 'documents');
      await mkdir(botDir, { recursive: true });
      const fileOnDisk = join(botDir, 'note.txt');
      await writeFile(fileOnDisk, 'hello from local bot api');

      const bigFileOnDisk = join(botDir, 'big.bin');
      await writeFile(bigFileOnDisk, new Uint8Array(64));

      const localFiles = createTelegramLocalFiles({ root, token });
      let httpFileFetches = 0;

      const stubFetch = async (
        url: string | URL,
        init?: RequestInit,
      ): Promise<Response> => {
        const str = String(url);
        if (str.includes('/file/bot')) {
          httpFileFetches += 1;
          return new Response('should not fetch', { status: 500 });
        }
        const parsed = JSON.parse(String(init?.body ?? '{}'));
        const filePath =
          parsed.file_id === 'big' ? 'documents/big.bin' : 'documents/note.txt';
        return Response.json({
          ok: true,
          result: { file_id: parsed.file_id, file_path: filePath },
        });
      };

      // Exceeding maxBytes refuses before reading and keeps the file intact.
      let caughtBig: unknown;
      try {
        await downloadTelegramBotFile({
          token,
          fileId: 'big',
          localFiles,
          maxBytes: 16,
          removeAfterRead: true,
          fetch: stubFetch,
        });
      } catch (error) {
        caughtBig = error;
      }
      expect(instanceOf(caughtBig, TelegramFileDownloadError).reason).toBe('too-large');
      expect((await stat(bigFileOnDisk)).size).toBe(64);

      const read = await downloadTelegramBotFile({
        token,
        fileId: 'small',
        localFiles,
        maxBytes: 1024,
        removeAfterRead: true,
        fetch: stubFetch,
      });
      expect(read.source).toBe('local-file');
      expect(new TextDecoder().decode(read.bytes)).toBe('hello from local bot api');
      expect(httpFileFetches).toBe(0);
      await expect(stat(fileOnDisk)).rejects.toThrow();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test('redacts bot tokens on every download network or HTTP error path', async () => {
    const secret = 'SECRET_LEAK_GUARD_TOKEN_ABCDEF123456';
    const token = `700402:${secret}`;

    let caughtNet: unknown;
    try {
      await downloadTelegramBotFile({
        token,
        fileId: 'err-net',
        fetch: async (url) => {
          const str = String(url);
          if (str.endsWith('/getFile')) {
            return Response.json({
              ok: true,
              result: { file_id: 'err-net', file_path: 'voice/msg.ogg' },
            });
          }
          throw new Error(`ECONNRESET fetching ${str}`);
        },
      });
    } catch (error) {
      caughtNet = error;
    }
    const netErr = instanceOf(caughtNet, TelegramFileDownloadError);
    expect(netErr.reason).toBe('network-error');
    expect(netErr.message).not.toContain(secret);
    expect(netErr.message).toContain('700402:[redacted]');

    let caughtHttp: unknown;
    try {
      await downloadTelegramBotFile({
        token,
        fileId: 'err-http',
        fetch: async (url) => {
          const str = String(url);
          if (str.endsWith('/getFile')) {
            return Response.json({
              ok: true,
              result: { file_id: 'err-http', file_path: 'voice/missing.ogg' },
            });
          }
          return new Response('not found', { status: 404 });
        },
      });
    } catch (error) {
      caughtHttp = error;
    }
    const httpErr = instanceOf(caughtHttp, TelegramFileDownloadError);
    expect(httpErr.reason).toBe('http-error');
    expect(httpErr.status).toBe(404);
    expect(httpErr.message).not.toContain(secret);
  });

  test('streams HTTP downloads directly to destinationPath, enforces Content-Length and stream maxBytes, redacts tokens, and removes incomplete staging files on failure', async () => {
    const secret = 'STREAM_DISK_SECRET_TOKEN_998877';
    const token = `700405:${secret}`;
    const bigPayload = new Uint8Array(200 * 1024);
    for (let i = 0; i < bigPayload.byteLength; i += 1) bigPayload[i] = (i * 13) & 0xff;

    const server = await startServer((req, res) => {
      if (req.url === `/bot${token}/getFile`) {
        const chunks: Buffer[] = [];
        req.on('data', (c: Buffer) => chunks.push(c));
        req.on('end', () => {
          const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              ok: true,
              result: {
                file_id: parsed.file_id,
                file_unique_id: `uniq-${parsed.file_id}`,
                file_path: `videos/${parsed.file_id}.bin`,
              },
            }),
          );
        });
        return;
      }
      if (req.url === `/file/bot${token}/videos/ok.bin`) {
        res.writeHead(200, {
          'content-type': 'application/octet-stream',
          'content-length': bigPayload.byteLength,
        });
        // Write in multiple chunks to exercise streaming writes.
        for (let offset = 0; offset < bigPayload.byteLength; offset += 32 * 1024) {
          res.write(bigPayload.subarray(offset, offset + 32 * 1024));
        }
        res.end();
        return;
      }
      if (req.url === `/file/bot${token}/videos/oversized-cl.bin`) {
        res.writeHead(200, { 'content-length': 500_000 });
        res.end(new Uint8Array(1024));
        return;
      }
      if (req.url === `/file/bot${token}/videos/oversized-stream.bin`) {
        res.writeHead(200, { 'content-type': 'application/octet-stream' });
        res.write(new Uint8Array(64));
        res.end(new Uint8Array(64));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const dir = await mkdtemp(join(tmpdir(), 'stitchkit-tg-disk-download-'));
    try {
      const destPath = join(dir, 'nested', 'downloaded.bin');
      const saved = await downloadTelegramBotFile({
        token,
        fileId: 'ok',
        apiRoot: server.url,
        maxBytes: 256 * 1024,
        destinationPath: destPath,
      });
      expect(saved).toEqual({
        fileId: 'ok',
        fileUniqueId: 'uniq-ok',
        filePath: 'videos/ok.bin',
        destinationPath: destPath,
        sizeBytes: bigPayload.byteLength,
        source: 'http',
      });
      expect('bytes' in saved).toBe(false);
      expect(new Uint8Array(await readFile(destPath))).toEqual(bigPayload);
      expect(await readdir(join(dir, 'nested'))).toEqual(['downloaded.bin']);

      // Content-Length refusal creates no destination or staging file.
      const clDest = join(dir, 'cl-fail.bin');
      let caughtCl: unknown;
      try {
        await downloadTelegramBotFile({
          token,
          fileId: 'oversized-cl',
          apiRoot: server.url,
          maxBytes: 1024,
          destinationPath: clDest,
        });
      } catch (error) {
        caughtCl = error;
      }
      expect(instanceOf(caughtCl, TelegramFileDownloadError).reason).toBe('too-large');
      await expect(stat(clDest)).rejects.toThrow();

      // Stream maxBytes refusal cleans up its staging file and preserves any pre-existing destination.
      const existingDest = join(dir, 'existing.bin');
      await writeFile(existingDest, 'keep-me');
      let caughtStreamLimit: unknown;
      try {
        await downloadTelegramBotFile({
          token,
          fileId: 'oversized-stream',
          apiRoot: server.url,
          maxBytes: 100,
          destinationPath: existingDest,
        });
      } catch (error) {
        caughtStreamLimit = error;
      }
      expect(instanceOf(caughtStreamLimit, TelegramFileDownloadError).reason).toBe(
        'too-large',
      );
      expect(await readFile(existingDest, 'utf8')).toBe('keep-me');

      // Mid-stream network error redacts the bot token and cleans up the partial staging file.
      const errDest = join(dir, 'err-stream.bin');
      let caughtStreamErr: unknown;
      try {
        await downloadTelegramBotFile({
          token,
          fileId: 'mid-error',
          maxBytes: 1024,
          destinationPath: errDest,
          fetch: async (url) => {
            const str = String(url);
            if (str.endsWith('/getFile')) {
              return Response.json({
                ok: true,
                result: { file_id: 'mid-error', file_path: 'videos/mid-error.bin' },
              });
            }
            const failingStream = new ReadableStream<Uint8Array>({
              start(controller) {
                controller.enqueue(new Uint8Array([1, 2, 3, 4]));
              },
              pull(controller) {
                controller.error(new Error(`reset reading ${str}`));
              },
            });
            return new Response(failingStream, { status: 200 });
          },
        });
      } catch (error) {
        caughtStreamErr = error;
      }
      const streamErr = instanceOf(caughtStreamErr, TelegramFileDownloadError);
      expect(streamErr.reason).toBe('network-error');
      expect(streamErr.message).not.toContain(secret);
      expect(streamErr.message).toContain('700405:[redacted]');
      await expect(stat(errDest)).rejects.toThrow();

      // Mid-stream abort rejects with the abort reason and leaves no staging file behind.
      const abortDest = join(dir, 'abort-stream.bin');
      const controller = new AbortController();
      const abortReasonError = new Error('download cancelled');
      await expect(
        downloadTelegramBotFile({
          token,
          fileId: 'mid-abort',
          maxBytes: 1024,
          destinationPath: abortDest,
          signal: controller.signal,
          fetch: async (url) => {
            if (String(url).endsWith('/getFile')) {
              return Response.json({
                ok: true,
                result: { file_id: 'mid-abort', file_path: 'videos/mid-abort.bin' },
              });
            }
            let sent = false;
            const hangingStream = new ReadableStream<Uint8Array>({
              pull(ctrl) {
                if (!sent) {
                  sent = true;
                  ctrl.enqueue(new Uint8Array([9, 8, 7]));
                  setTimeout(() => controller.abort(abortReasonError), 10);
                  return;
                }
                return new Promise(() => undefined);
              },
            });
            return new Response(hangingStream, { status: 200 });
          },
        }),
      ).rejects.toBe(abortReasonError);
      await expect(stat(abortDest)).rejects.toThrow();

      // Verify zero leftover staging files across the whole temp directory.
      const topEntries = await readdir(dir);
      expect(topEntries.filter((name) => name.includes('.part-'))).toEqual([]);

      // Invalid destinationPath fails fast before calling getFile.
      let getFileCalls = 0;
      await expect(
        downloadTelegramBotFile({
          token,
          fileId: 'bad-dest',
          destinationPath: '   ',
          fetch: async () => {
            getFileCalls += 1;
            return Response.json({ ok: true, result: {} });
          },
        }),
      ).rejects.toThrow(TypeError);
      expect(getFileCalls).toBe(0);
    } finally {
      await server.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  test('streams createTelegramLocalFiles directly to destinationPath with maxBytes and removeAfterRead', async () => {
    const token = '700406:LOCAL_DISK_STREAM_TOKEN_112233';
    const root = await mkdtemp(join(tmpdir(), 'stitchkit-tg-local-disk-'));
    try {
      const botDir = join(root, token, 'videos');
      await mkdir(botDir, { recursive: true });
      const payload = new Uint8Array(150 * 1024);
      for (let i = 0; i < payload.byteLength; i += 1) payload[i] = (i * 7) & 0xff;
      const sourcePath = join(botDir, 'clip.mp4');
      await writeFile(sourcePath, payload);

      const localFiles = createTelegramLocalFiles({ root, token });
      const stubFetch = async (): Promise<Response> =>
        Response.json({
          ok: true,
          result: { file_id: 'local-clip', file_path: 'videos/clip.mp4' },
        });

      // Exceeding maxBytes refuses before copying and keeps the source file intact.
      const failDest = join(root, 'out-fail.mp4');
      let caughtBig: unknown;
      try {
        await downloadTelegramBotFile({
          token,
          fileId: 'local-clip',
          localFiles,
          maxBytes: 1024,
          destinationPath: failDest,
          removeAfterRead: true,
          fetch: stubFetch,
        });
      } catch (error) {
        caughtBig = error;
      }
      expect(instanceOf(caughtBig, TelegramFileDownloadError).reason).toBe('too-large');
      await expect(stat(failDest)).rejects.toThrow();
      expect((await stat(sourcePath)).size).toBe(payload.byteLength);

      // Within maxBytes streams to destinationPath and removes source after atomic publish.
      const okDest = join(root, 'out', 'clip.mp4');
      const saved = await downloadTelegramBotFile({
        token,
        fileId: 'local-clip',
        localFiles,
        maxBytes: 256 * 1024,
        destinationPath: okDest,
        removeAfterRead: true,
        fetch: stubFetch,
      });
      expect(saved).toEqual({
        fileId: 'local-clip',
        filePath: 'videos/clip.mp4',
        destinationPath: okDest,
        sizeBytes: payload.byteLength,
        source: 'local-file',
      });
      expect(new Uint8Array(await readFile(okDest))).toEqual(payload);
      await expect(stat(sourcePath)).rejects.toThrow();
      expect(await readdir(join(root, 'out'))).toEqual(['clip.mp4']);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
