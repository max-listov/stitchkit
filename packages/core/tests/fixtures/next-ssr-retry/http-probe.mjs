import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { listen, observeTimers, render } from './probe-server.mjs';

function checkGraph(route) {
  const entry = resolve('.next/server/app/api', route, 'route.js');
  const files = JSON.parse(readFileSync(`${entry}.nft.json`, 'utf8')).files;
  assert.ok(files.length > 0);
  for (const file of [entry, ...files.map((file) => resolve(dirname(entry), file))]) {
    if (!/\.[cm]?js$/.test(file)) continue;
    const code = readFileSync(file, 'utf8');
    assert.doesNotMatch(
      code,
      /@socket\.io\/bun-engine|#stitchkit-darwin-native|\bBun\.serve\(/,
      file,
    );
  }
}

async function checkCookie(url, seen) {
  const read = async (cookie) => {
    const response = await fetch(`${url}/api/preview`, {
      headers: { authorization: 'Bearer extra', ...(cookie ? { cookie } : {}) },
    });
    await response.text();
    return response.status;
  };
  for (const cookie of [
    null,
    'sid=',
    'sid=; sid=x',
    'sid=x;sid=',
    'sid=b%3Db;sid=b=b',
    'sid=b=b;sid=b%3Db',
  ]) {
    assert.equal(await read(cookie), 401);
  }
  assert.equal(seen.length, 0);
  assert.equal(await read(' other=extra; sid = a%253Db= ; sid=a%253Db='), 200);
  assert.deepEqual(seen, [{ cookie: 'sid=a%253Db=', method: 'GET', auth: undefined }]);
}

async function checkXml(url) {
  for (const method of ['GET', 'HEAD']) {
    for (const [extra, status] of [
      [{}, 304],
      [{ 'accept-language': 'fr' }, 200],
      [{ 'x-denied': '1' }, 403],
      [{ 'x-unavailable': '1' }, 503],
    ]) {
      const res = await fetch(`${url}/api/xml`, {
        method,
        headers: { 'if-none-match': '"other", W/"en-1"', ...extra },
      });
      assert.equal(res.status, status);
      assert.equal(
        await res.text(),
        method === 'GET' && status === 200 ? '<catalog lang="fr"/>' : '',
      );
      assert.equal(
        res.headers.get('cache-control'),
        status >= 400 ? 'no-store' : 'public, max-age=0, s-maxage=300, must-revalidate',
      );
      if (status >= 400) assert.equal(res.headers.get('retry-after'), '300');
      else {
        assert.match(res.headers.get('vary'), /Accept-Language/i);
        assert.equal(res.headers.get('etag'), status === 304 ? '"en-1"' : '"fr-1"');
      }
    }
  }
}

const control = process.argv[2] === 'control';
const seen = [];
const origin = await listen((req, res) => {
  seen.push({
    cookie: req.headers.cookie,
    method: req.method,
    auth: req.headers.authorization,
  });
  res.writeHead(200).end('ok');
});
process.env.PREVIEW_ORIGIN = origin.url;
const measure = observeTimers();
try {
  await render(async (url) => {
    if (!control) {
      for (const route of ['preview', 'xml']) checkGraph(route);
      await checkCookie(url, seen);
      await checkXml(url);
    }
    await Promise.all(
      ['one', 'two'].map(async (id) => {
        const key = control ? `control-${id}` : id;
        const response = await fetch(`${url}/gc/${key}`);
        const html = await response.text();
        assert.equal(response.status, 200);
        for (const marker of [
          `data-owner="${key}"`,
          `data-result="${key}"`,
          'data-local="true"',
        ])
          assert.ok(html.includes(marker), marker);
      }),
    );
  });
} finally {
  await origin.close();
}
const timers = await measure();
console.log('SSR after Next.close', { control, ...timers });
assert.equal(timers.defaults, control ? 2 : 0);
assert.equal(timers.overrides, control ? 2 : 0);
// The isolated positive control deliberately retains two timers per render.
if (control) process.exit(0);
