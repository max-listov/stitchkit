import assert from 'node:assert/strict';
import { createTraceContext, formatTraceparent } from 'stitchkit/observability';
import { startCatalog } from './catalog-server.mjs';
import { observeTimers, render } from './probe-server.mjs';

const full = process.argv[2] === '--full';
const size = full ? 40_000 : 64;
const concurrency = 12;
const limits = { p50: 350, p95: 800, p99: 1500 };
const api = await startCatalog();
process.env.CATALOG_ORIGIN = api.url;
let issued = 0;
let pending = 0;
let peak = 0;

function checkContent({ html, id, locale, reader, trace }) {
  for (const token of [
    `<title>${locale}-${id}-${reader}</title>`,
    `data-id="${id}"`,
    `data-locale="${locale}"`,
    `data-reader="${reader}"`,
    `data-trace="${trace}"`,
  ])
    assert.ok(html.includes(token), `incorrect rendering: ${token}`);
}

async function visit(url, locale, id, state = 'found') {
  const reader = String(++issued);
  const trace = createTraceContext();
  const path = `/${locale}/catalog/${id}`;
  peak = Math.max(peak, ++pending);
  const started = performance.now();
  try {
    const response = await fetch(url + path, {
      headers: {
        'user-agent': 'Twitterbot',
        'x-reader': reader,
        traceparent: formatTraceparent(trace),
      },
      signal: AbortSignal.timeout(10_000),
    });
    const stream = response.body.getReader();
    const first = await stream.read();
    const ttfb = performance.now() - started;
    assert.ok(first.value?.length);
    const chunks = [first.value];
    for (;;) {
      const chunk = await stream.read();
      if (chunk.done) break;
      chunks.push(chunk.value);
    }
    const html = Buffer.concat(chunks).toString('utf8');
    assert.equal(response.status, state === 'missing' ? 404 : 200, path);
    const read = api.reads.get(reader);
    api.reads.delete(reader);
    assert.ok(read, `missing API read: ${path}`);
    assert.equal(read.count, 1, 'metadata and page must share one read');
    assert.equal(read.trace, trace.traceId);
    assert.equal(read.id, id);
    assert.equal(read.locale, locale);
    assert.ok(read.budget > 0 && read.budget <= (id === 'slow' ? 450 : 4950));
    assert.ok(read.remaining > 0 && read.remaining <= read.budget);
    const result = {
      html,
      path,
      reader,
      id,
      locale,
      trace: read.trace,
      ttfb,
      status: response.status,
    };
    if (state !== 'missing') assert.ok(html.includes(`data-state="${state}"`), path);
    if (state === 'found') checkContent(result);
    return result;
  } finally {
    pending--;
  }
}

function threshold(samples, budget) {
  const sorted = samples.toSorted((a, b) => a - b);
  const report = {};
  for (const [label, limit] of Object.entries(budget)) {
    const observed =
      sorted[Math.ceil((sorted.length * Number(label.slice(1))) / 100) - 1];
    assert.ok(observed <= limit, `TTFB ${label}: ${observed} > ${limit}`);
    report[label] = Number(observed.toFixed(2));
  }
  return report;
}

function verifyCoverage(seen) {
  for (let n = 0; n < size; n++) {
    assert.ok(
      seen.has(`/${n % 2 ? 'fr' : 'en'}/catalog/${Math.floor(n / 2)}`),
      `missing address ${n}`,
    );
  }
  assert.equal(seen.size, size);
}

function memory() {
  global.gc();
  const { rss, heapUsed } = process.memoryUsage();
  return { rss: Math.round(rss / 2 ** 20), heap: Math.round(heapUsed / 2 ** 20) };
}

async function burst(url) {
  const batch = await Promise.all(
    Array.from({ length: concurrency }, () => visit(url, 'en', 'same')),
  );
  assert.equal(new Set(batch.map((x) => x.trace)).size, concurrency);
  assert.throws(
    () => checkContent({ ...batch[0], html: batch[1].html }),
    /incorrect rendering/,
  );
  api.assertIdle();
}

async function crawl(url) {
  const times = [];
  const seen = new Set();
  const statuses = {};
  let next = 0;
  async function worker() {
    while (next < size) {
      const n = next++;
      const { path, status, ttfb } = await visit(
        url,
        n % 2 ? 'fr' : 'en',
        String(Math.floor(n / 2)),
      );
      seen.add(path);
      statuses[status] = (statuses[status] ?? 0) + 1;
      times.push(ttfb);
      if (seen.size % 2000 === 0)
        console.log(
          'SSR',
          seen.size,
          '/',
          size,
          'RSS MiB',
          Math.round(process.memoryUsage().rss / 2 ** 20),
        );
    }
  }
  await Promise.all(Array.from({ length: concurrency }, worker));
  verifyCoverage(seen);
  assert.equal(times.length, size);
  seen.delete('/en/catalog/0');
  assert.throws(() => verifyCoverage(seen), /missing address 0/);
  return { addresses: times.length, statuses, ttfbMs: threshold(times, limits) };
}

async function controls(url) {
  const health = async (ready) => {
    for (const [path, status] of [
      ['/live', 200],
      ['/ready', ready],
    ]) {
      const res = await fetch(api.url + path);
      await res.text();
      assert.equal(res.status, status);
    }
  };
  await health(200);
  api.health('unhealthy');
  await health(503);
  api.health('healthy');
  await health(200);
  await visit(url, 'en', 'missing', 'missing');
  await visit(url, 'en', 'failure', 'unavailable');
  const delayed = await visit(url, 'en', 'delay');
  assert.throws(() => threshold([delayed.ttfb], { p95: 80 }), /TTFB p95/);
  const first = await visit(url, 'en', '1');
  const second = await visit(url, 'fr', '2');
  for (const [a, b] of [
    [first, second],
    [second, first],
  ]) {
    assert.throws(() => checkContent({ ...a, html: b.html }), /incorrect rendering/);
  }
  const deadline = AbortSignal.timeout(15_000);
  const bounded = (promise) =>
    Promise.race([
      promise,
      new Promise((_, reject) => {
        deadline.throwIfAborted();
        deadline.addEventListener('abort', () => reject(deadline.reason), { once: true });
      }),
    ]);
  try {
    await visit(url, 'en', 'slow', 'timeout');
    await bounded(api.aborted.promise);
    assert.throws(api.assertIdle, /unreleased operation/);
    await visit(url, 'fr', 'slow', 'busy');
    assert.equal(api.slow.getSnapshot().active, 1);
    assert.equal(api.slow.getSnapshot().refused, 1);
  } finally {
    api.release.resolve();
  }
  await bounded(api.settled.promise);
  api.assertIdle();
}

const stop = observeTimers();
try {
  await render(async (url) => {
    await controls(url);
    await burst(url);
    const warm = memory();
    const report = await crawl(url);
    await burst(url);
    await burst(url);
    const after = memory();
    console.log('SSR profile', {
      ...report,
      peak,
      apiPeak: api.peak,
      warmMiB: warm,
      afterMiB: after,
      reads: issued,
    });
    assert.ok(after.rss - warm.rss <= 512, 'RSS growth');
    assert.ok(after.heap - warm.heap <= 128, 'retained heap growth');
    assert.equal(peak, concurrency);
  });
} finally {
  await api.close();
}
const timers = await stop();
console.log('SSR timers after shutdown', timers);
assert.equal(timers.defaults + timers.overrides, 0);
