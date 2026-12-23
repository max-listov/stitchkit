/**
 * The shared SSRF-guarded fetch + size-capped read (`internal/secure-fetch`),
 * behind `view_file`, `mountDownload` and the CLI downloader. Locks in the
 * private-host / numeric-disguise / scheme rejections and the per-redirect-hop
 * re-validation (a public host must not be able to `302` to an internal address
 * or a `file:` scheme), plus the body size cap.
 */
import { describe, expect, test } from 'bun:test';
import { isPrivateIp } from '../src/internal/safe-fetch-policy';
import {
  assertPublicUrl,
  fetchGuarded,
  fetchPinnedDocument,
  readCapped,
} from '../src/internal/secure-fetch';
import { ViewFileInputSchema } from '../src/tools/transfer/view-file-contract';

describe('isPrivateIp', () => {
  test('flags loopback / private / link-local / CGNAT / ULA', () => {
    for (const ip of [
      '127.0.0.1',
      '10.0.0.1',
      '192.168.1.1',
      '169.254.169.254',
      '172.16.0.1',
      '100.64.0.1',
      '0.0.0.0',
      '192.0.2.1',
      '198.18.0.1',
      '198.51.100.1',
      '203.0.113.1',
      '224.0.0.1',
      '255.255.255.255',
      '::1',
      'fd00::1',
      'fe80::1',
      'ff02::1',
      '2001:db8::1',
      '2002::1',
      '3fff::1',
      '::ffff:127.0.0.1',
      '::ffff:7f00:1',
      '::ffff:a00:1',
      '::ffff:c0a8:1',
      '::ffff:a9fe:a9fe',
      '::ffff:6440:1',
    ]) {
      expect(isPrivateIp(ip)).toBe(true);
    }
  });

  test('passes genuine public addresses', () => {
    for (const ip of [
      '1.1.1.1',
      '8.8.8.8',
      '93.184.216.34',
      '2606:4700:4700::1111',
      '::ffff:8.8.8.8',
      '::ffff:808:808',
    ]) {
      expect(isPrivateIp(ip)).toBe(false);
    }
  });
});

describe('fetchPinnedDocument policy boundary', () => {
  test('rejects invalid limits before opening a socket', async () => {
    await expect(
      fetchPinnedDocument(new URL('https://1.1.1.1/'), { maxBytes: 0, timeoutMs: 1 }),
    ).rejects.toThrow(/maxBytes/);
    await expect(
      fetchPinnedDocument(new URL('https://1.1.1.1/'), { maxBytes: 1, timeoutMs: 0 }),
    ).rejects.toThrow(/timeoutMs/);
    await expect(
      fetchPinnedDocument(new URL('https://1.1.1.1/'), {
        maxBytes: 1,
        timeoutMs: 1,
        maxRedirects: -1,
      }),
    ).rejects.toThrow(/maxRedirects/);
  });

  test('enforces TLS, credential and private-address policy before network I/O', async () => {
    const options = { maxBytes: 1024, timeoutMs: 100, requireHttps: true };
    await expect(
      fetchPinnedDocument(new URL('http://1.1.1.1/'), options),
    ).rejects.toThrow(/https/);
    await expect(
      fetchPinnedDocument(new URL('https://user:pass@1.1.1.1/'), options),
    ).rejects.toThrow(/credentials/);
    await expect(
      fetchPinnedDocument(new URL('https://127.0.0.1/'), options),
    ).rejects.toThrow(/private/);
  });
});

describe('assertPublicUrl — SSRF guard', () => {
  test('rejects a non-http(s) scheme (file:)', async () => {
    await expect(assertPublicUrl(new URL('file:///etc/passwd'))).rejects.toThrow(
      /non-http/,
    );
  });

  test('rejects a private / loopback / metadata address', async () => {
    for (const u of [
      'http://127.0.0.1/',
      'http://169.254.169.254/latest/meta-data/',
      'http://10.0.0.1/',
      'http://192.168.0.1/',
      'http://[::ffff:127.0.0.1]/',
      'http://[::ffff:7f00:1]/',
      'http://[::ffff:a00:1]/',
    ]) {
      await expect(assertPublicUrl(new URL(u))).rejects.toThrow(/private/);
    }
  });

  test('rejects a numeric-IP host (WHATWG canonicalises 2130706433 / 0x7f000001 → 127.0.0.1)', async () => {
    // The URL parser normalises an integer / hex IPv4 to dotted form, so these
    // are caught as a private address; the `NUMERIC_HOST` regex is the belt for
    // forms the parser leaves un-normalised. Either way they must be blocked.
    await expect(assertPublicUrl(new URL('http://2130706433/'))).rejects.toThrow();
    await expect(assertPublicUrl(new URL('http://0x7f000001/'))).rejects.toThrow();
  });

  test('rejects localhost / .local / .internal', async () => {
    await expect(assertPublicUrl(new URL('http://localhost/'))).rejects.toThrow(
      /internal/,
    );
    await expect(assertPublicUrl(new URL('http://svc.internal/'))).rejects.toThrow(
      /internal/,
    );
  });

  test('allows a public IP literal (no DNS lookup needed)', async () => {
    await expect(assertPublicUrl(new URL('http://1.1.1.1/'))).resolves.toBeUndefined();
  });

  test('the DNS lookup honours an aborted signal (a slow resolver cannot outlive the deadline)', async () => {
    const controller = new AbortController();
    controller.abort(new Error('deadline'));
    // A hostname (not an IP literal) forces the lookup path; the pre-aborted
    // signal must short-circuit it instead of waiting on the resolver.
    const startedAt = performance.now();
    await expect(
      assertPublicUrl(new URL('https://example.com/'), controller.signal),
    ).rejects.toThrow(/deadline/);
    expect(performance.now() - startedAt).toBeLessThan(200);
  });
});

describe('fetchGuarded — per-redirect-hop re-validation', () => {
  test('aborts a non-responsive fetch at the configured timeout', async () => {
    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch: () => new Promise<Response>(() => undefined),
    });
    try {
      const startedAt = performance.now();
      await expect(
        fetchGuarded(new URL(`http://127.0.0.1:${server.port}/`), true, {
          timeoutMs: 20,
        }),
      ).rejects.toThrow();
      expect(performance.now() - startedAt).toBeLessThan(500);
    } finally {
      server.stop(true);
    }
  });
  test('a redirect chain shares ONE header deadline (regression: per-hop reset)', async () => {
    // Each hop stalls ~80 ms before redirecting to the next; with a 150 ms
    // budget a per-hop timer would happily walk all six hops (~480 ms+), while
    // a single shared deadline must abort near 150 ms.
    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch: async (req) => {
        const hop = Number(new URL(req.url).searchParams.get('hop') ?? 0);
        await new Promise((resolve) => setTimeout(resolve, 80));
        return new Response(null, {
          status: 302,
          headers: { location: `/?hop=${hop + 1}` },
        });
      },
    });
    try {
      const startedAt = performance.now();
      await expect(
        fetchGuarded(new URL(`http://127.0.0.1:${server.port}/?hop=0`), true, {
          timeoutMs: 150,
        }),
      ).rejects.toThrow(/response headers within/);
      expect(performance.now() - startedAt).toBeLessThan(400);
    } finally {
      server.stop(true);
    }
  });

  test('a body slower than the header deadline still completes (separate body budget)', async () => {
    // Headers arrive instantly, the body drips past the 100 ms header deadline
    // — the download must NOT be killed by the connection budget.
    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch: () =>
        new Response(
          new ReadableStream({
            async start(controller) {
              controller.enqueue(new TextEncoder().encode('part1-'));
              await new Promise((resolve) => setTimeout(resolve, 250));
              controller.enqueue(new TextEncoder().encode('part2'));
              controller.close();
            },
          }),
        ),
    });
    try {
      const res = await fetchGuarded(new URL(`http://127.0.0.1:${server.port}/`), true, {
        timeoutMs: 100,
      });
      await expect(res.text()).resolves.toBe('part1-part2');
    } finally {
      server.stop(true);
    }
  });

  test('a drip-feed body is still bounded by the body deadline', async () => {
    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch: () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode('x'));
              // …and never close or enqueue again.
            },
          }),
        ),
    });
    try {
      const res = await fetchGuarded(new URL(`http://127.0.0.1:${server.port}/`), true, {
        timeoutMs: 1000,
        bodyTimeoutMs: 100,
      });
      const startedAt = performance.now();
      await expect(res.text()).rejects.toThrow();
      expect(performance.now() - startedAt).toBeLessThan(1000);
    } finally {
      server.stop(true);
    }
  });

  test('rejects a redirect to an internal address', async () => {
    // The first hop is answered by the transport seam; the redirect target is
    // validated before any socket for it is opened.
    await expect(
      fetchGuarded(new URL('http://1.1.1.1/'), false, {
        transport: async () =>
          new Response(null, {
            status: 302,
            headers: { location: 'http://169.254.169.254/' },
          }),
      }),
    ).rejects.toThrow(/private/);
  });

  test('rejects a redirect to a file: scheme (no local-file read)', async () => {
    await expect(
      fetchGuarded(new URL('http://1.1.1.1/'), false, {
        transport: async () =>
          new Response(null, {
            status: 302,
            headers: { location: 'file:///etc/passwd' },
          }),
      }),
    ).rejects.toThrow(/non-http/);
  });

  test('rejects a non-http(s) URL even when private hosts are allowed', async () => {
    await expect(fetchGuarded(new URL('file:///etc/passwd'), true)).rejects.toThrow(
      /non-http/,
    );
  });

  test('rejects a redirect to file: even when private hosts are allowed', async () => {
    await expect(
      fetchGuarded(new URL('http://127.0.0.1/'), true, {
        transport: async () =>
          new Response(null, {
            status: 302,
            headers: { location: 'file:///etc/passwd' },
          }),
      }),
    ).rejects.toThrow(/non-http/);
  });

  test('returns a non-redirect response unchanged', async () => {
    const res = await fetchGuarded(new URL('http://1.1.1.1/'), false, {
      transport: async () => new Response('ok', { status: 200 }),
    });
    expect(res.status).toBe(200);
    await expect(res.text()).resolves.toBe('ok');
  });

  test('allowPrivate bypasses the host guard (trusted-network opt-in)', async () => {
    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch: () => new Response('ok'),
    });
    try {
      const res = await fetchGuarded(new URL(`http://127.0.0.1:${server.port}/`), true);
      expect(res.status).toBe(200);
      await expect(res.text()).resolves.toBe('ok');
    } finally {
      server.stop(true);
    }
  });

  test('refuses a URL that carries credentials, on any hop', async () => {
    await expect(
      fetchGuarded(new URL('http://user:secret@1.1.1.1/'), false),
    ).rejects.toThrow(/credentials/);
    await expect(
      fetchGuarded(new URL('http://1.1.1.1/'), false, {
        transport: async () =>
          new Response(null, {
            status: 302,
            headers: { location: 'http://user:secret@1.1.1.1/' },
          }),
      }),
    ).rejects.toThrow(/credentials/);
  });

  test('monotonic allowlist ratchet blocks public→allowlisted and allowlisted→public→allowlisted pivots', async () => {
    // 1. Public hop redirecting to an allowlisted private host is refused (`redirect-pivot`).
    const pivot1 = await fetchGuarded(new URL('http://1.1.1.1/start'), ['adapter.lan'], {
      transport: async () =>
        new Response(null, {
          status: 302,
          headers: { location: 'http://adapter.lan/admin' },
        }),
    }).catch((error: unknown) => error);
    expect(pivot1).toMatchObject({ name: 'SafeFetchError', reason: 'redirect-pivot' });

    // 2. Allowlisted private → public → allowlisted private is also refused once it leaves the allowlist.
    let hop = 0;
    const pivot2 = await fetchGuarded(
      new URL('http://adapter.lan/start'),
      ['adapter.lan'],
      {
        lookup: async () => ['127.0.0.1'],
        transport: async () => {
          hop += 1;
          return new Response(null, {
            status: 302,
            headers: {
              location: hop === 1 ? 'http://1.1.1.1/bounce' : 'http://adapter.lan/admin',
            },
          });
        },
      },
    ).catch((error: unknown) => error);
    expect(hop).toBe(2);
    expect(pivot2).toMatchObject({ name: 'SafeFetchError', reason: 'redirect-pivot' });

    // 3. requireHttps refuses an https → http downgrade on a redirect hop.
    const downgrade = await fetchGuarded(new URL('https://1.1.1.1/start'), false, {
      requireHttps: true,
      transport: async () =>
        new Response(null, {
          status: 302,
          headers: { location: 'http://1.1.1.1/plain' },
        }),
    }).catch((error: unknown) => error);
    expect(downgrade).toMatchObject({ name: 'SafeFetchError', reason: 'https-required' });
  });
});

describe('fetchGuarded — DNS pinning (SSRF rebinding)', () => {
  /** A resolver that answers public for the check and private for a later connection. */
  function rebindingResolver(publicAddress = '93.184.216.34') {
    let calls = 0;
    return {
      get calls() {
        return calls;
      },
      lookup: async (_host: string) => {
        calls += 1;
        return calls === 1 ? [publicAddress] : ['127.0.0.1'];
      },
    };
  }

  test('the connection uses the validated address, and the resolver is asked once', async () => {
    const resolver = rebindingResolver();
    const seen: string[] = [];
    await expect(
      fetchGuarded(new URL('http://rebind.test/asset.png'), false, {
        lookup: resolver.lookup,
        transport: async (_url, resolved) => {
          seen.push(`${resolved.address}/${resolved.family}`);
          throw new Error('stop: the address is what this test asserts');
        },
      }),
    ).rejects.toThrow(/stop/);
    expect(seen).toEqual(['93.184.216.34/4']);
    expect(resolver.calls).toBe(1);
  });

  test('a rebinding answer cannot open a private socket: no second lookup, nothing reaches the loopback server', async () => {
    let connections = 0;
    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch: () => {
        connections += 1;
        return new Response('secret');
      },
    });
    const resolver = rebindingResolver();
    try {
      await expect(
        fetchGuarded(new URL(`http://rebind.test:${server.port}/asset.png`), false, {
          lookup: resolver.lookup,
          timeoutMs: 250,
        }),
      ).rejects.toThrow();
      expect(resolver.calls).toBe(1);
      expect(connections).toBe(0);
    } finally {
      server.stop(true);
    }
  });

  test('negative control: the second answer is a live private socket the counter sees', async () => {
    // The old shape resolved twice. The same resolver's second answer really is
    // reachable — so the zero connections above is a fact about the new path,
    // not a server nothing could have touched.
    let connections = 0;
    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch: () => {
        connections += 1;
        return new Response('secret');
      },
    });
    const resolver = rebindingResolver();
    try {
      const [validated] = await resolver.lookup('rebind.test');
      const [connected] = await resolver.lookup('rebind.test');
      expect(isPrivateIp(validated ?? '')).toBe(false);
      expect(isPrivateIp(connected ?? '')).toBe(true);
      await expect(
        fetch(`http://${connected}:${server.port}/asset.png`).then((res) => res.text()),
      ).resolves.toBe('secret');
      expect(connections).toBe(1);
    } finally {
      server.stop(true);
    }
  });

  test('every redirect hop is validated and pinned on its own', async () => {
    let connections = 0;
    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch: () => {
        connections += 1;
        return new Response('secret');
      },
    });
    const resolver = rebindingResolver();
    try {
      await expect(
        fetchGuarded(new URL('http://first.test/start'), false, {
          lookup: resolver.lookup,
          transport: async () =>
            new Response(null, {
              status: 302,
              headers: { location: `http://rebind.test:${server.port}/secret` },
            }),
        }),
      ).rejects.toThrow(/private/);
      // First hop resolved public; the second hop's answer was private and refused
      // before a socket was opened for it.
      expect(resolver.calls).toBe(2);
      expect(connections).toBe(0);
    } finally {
      server.stop(true);
    }
  });

  test('TLS is still verified: a pinned https URL does not accept a plain-HTTP peer', async () => {
    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch: () => new Response('plain'),
    });
    try {
      await expect(
        fetchGuarded(new URL(`https://127.0.0.1:${server.port}/`), true, {
          timeoutMs: 1_000,
        }),
      ).rejects.toThrow();
    } finally {
      server.stop(true);
    }
  });
});

describe('view_file input boundary', () => {
  test('rejects more than twenty targets before the handler runs', () => {
    const result = ViewFileInputSchema.safeParse({
      paths: Array.from({ length: 21 }, (_, index) => `https://example.com/${index}.png`),
    });

    expect(result.success).toBe(false);
  });
});

describe('readCapped — size cap', () => {
  test('reads a body under the cap', async () => {
    const buf = await readCapped(new Response(new Uint8Array([1, 2, 3])), 1024);
    expect(buf?.length).toBe(3);
  });

  test('returns null when the body exceeds the cap', async () => {
    const buf = await readCapped(new Response(new Uint8Array(100)), 10);
    expect(buf).toBeNull();
  });
});
