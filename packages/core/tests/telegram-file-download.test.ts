import { describe, expect, test } from 'bun:test';
import { mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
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
});
