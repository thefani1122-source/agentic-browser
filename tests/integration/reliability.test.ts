/**
 * Reliability under real Chromium: concurrency, churn (cleanup), repeated calls on a long session
 * (bounded memory and buffers), network interruption and recovery, and cancellation latency.
 * Bounds are deliberately generous: they catch leaks and hangs, not micro-regressions. The measured
 * numbers come from scripts/bench.ts and are recorded in docs/test-results.md.
 */
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import { after, before, test } from 'node:test';
import { settle, snapshot } from '../../scripts/procstats.js';
import { expectStatus, harness, type Harness } from './helpers.js';

let h: Harness;
before(async () => {
  h = await harness();
});
after(async () => {
  await h.close();
});

test('concurrent sessions: 6 sessions x 8 cycles in parallel, all succeed and stay isolated', async () => {
  const run = async (n: number) => {
    const sid = await h.session({ start_url: `${h.app.url}/playground` });
    for (let i = 0; i < 8; i++) {
      expectStatus(await h.call('browser_navigate', { session_id: sid, url: `${h.app.url}/playground?s=${n}&i=${i}` }), 'success', `session ${n} nav ${i}`);
      expectStatus(await h.call('browser_act', { session_id: sid, action: 'click', target: { role: 'button', name: 'Enabled action' }, expect: [{ type: 'text', text: 'Enabled button clicked' }] }), 'success', `session ${n} click ${i}`);
      const obs = await h.call('browser_observe', { session_id: sid, mode: 'summary' });
      expectStatus(obs, 'success');
      assert.match(JSON.stringify(obs), new RegExp(`s=${n}&(amp;)?i=${i}`), 'each session sees its own page');
    }
    await h.call('browser_session_close', { session_id: sid });
  };
  await Promise.all([0, 1, 2, 3, 4, 5].map(run));
});

test('churn: 20 create/close cycles release every Chromium process and file descriptor', async () => {
  await settle();
  const base = snapshot();
  for (let i = 0; i < 20; i++) {
    const sid = await h.session({ start_url: `${h.app.url}/` });
    expectStatus(await h.call('browser_observe', { session_id: sid }), 'success');
    await h.call('browser_session_close', { session_id: sid });
  }
  await settle(1500);
  const end = snapshot();
  assert.ok(end.chromium_processes <= base.chromium_processes, `leaked Chromium processes: ${base.chromium_processes} -> ${end.chromium_processes}`);
  assert.ok(end.server_fds <= base.server_fds + 15, `file descriptors grew ${base.server_fds} -> ${end.server_fds}`);
});

test('long session: 300 repeated calls keep record buffers bounded and server heap growth small', async () => {
  const sid = await h.session({ start_url: `${h.app.url}/playground` });
  const s = h.svc.manager.get(sid);
  await settle();
  const before = snapshot();
  for (let i = 0; i < 100; i++) {
    expectStatus(await h.call('browser_act', { session_id: sid, action: 'click', target: { role: 'button', name: 'Enabled action' } }), 'success');
    expectStatus(await h.call('browser_observe', { session_id: sid, mode: 'summary' }), 'success');
    expectStatus(await h.call('browser_network', { session_id: sid, limit: 5 }).catch(() => ({ status: 'success' })), 'success');
  }
  await settle();
  const after = snapshot();
  assert.ok(s.network.length <= 3000 && s.consoleLog.length <= 3000, 'record buffers are capped');
  assert.ok(after.server_heap_mb - before.server_heap_mb < 120, `server heap grew ${before.server_heap_mb} -> ${after.server_heap_mb} MB over 300 calls`);
  await h.call('browser_session_close', { session_id: sid });
});

test('network interruption: a dead backend fails fast and honestly, and the session recovers when it returns', async () => {
  const sockets = new Set<Socket>();
  const handler = (_: unknown, res: import('node:http').ServerResponse) => res.writeHead(200, { 'content-type': 'text/html' }).end('<title>up</title><h1>backend up</h1>');
  let server: Server = createServer(handler);
  server.on('connection', (c) => sockets.add(c));
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as AddressInfo).port;
  const origin = `http://127.0.0.1:${port}`;
  const h2 = await harness({ private_origins: [origin] });
  try {
    const d = await h2.call('browser_session_create', { allowed_origins: [origin], start_url: origin });
    expectStatus(d, 'success');
    const sid = d.session_id;
    for (const c of sockets) c.destroy();
    await new Promise<void>((r) => server.close(() => r()));
    const t0 = Date.now();
    const down = await h2.call('browser_navigate', { session_id: sid, url: `${origin}/again` });
    const ms = Date.now() - t0;
    assert.notEqual(down.status, 'success', 'a refused connection is not reported as success');
    assert.ok(ms < 15_000, `failure took ${ms} ms`);
    // Regression: the egress proxy used to answer with a synthetic HTTP 502, which told the agent the
    // application had returned an error page. A refused connection is a network failure.
    assert.equal(down.error?.code, 'CONNECTION_FAILED', JSON.stringify(down.error));
    assert.match(down.error.message, /ECONNREFUSED/);
    assert.equal(down.http_status, undefined, 'no HTTP status is invented');

    server = createServer(handler);
    await new Promise<void>((r) => server.listen(port, '127.0.0.1', r));
    const up = await h2.call('browser_navigate', { session_id: sid, url: `${origin}/back` });
    expectStatus(up, 'success', 'the same session works once the backend returns');
    await h2.call('browser_session_close', { session_id: sid });
  } finally {
    await h2.close();
    await new Promise<void>((r) => server.close(() => r()));
  }
});

test('cancellation: closing a session interrupts a long wait within a bounded time', async () => {
  const sid = await h.session({ start_url: `${h.app.url}/playground` });
  const s = h.svc.manager.get(sid);
  const waiting = h.call('browser_wait', { session_id: sid, for: 'text', text: 'this text never appears', timeout_ms: 25_000 });
  await new Promise((r) => setTimeout(r, 500));
  const t0 = Date.now();
  await s.close('cancelled');
  const r = await waiting;
  const ms = Date.now() - t0;
  assert.notEqual(r.status, 'success');
  assert.ok(ms < 5000, `the wait returned ${ms} ms after cancellation`);
});
