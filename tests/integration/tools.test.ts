// Remaining tools against real Chromium: wait, batch, trace, diagnostics connector, tab limit, emulation details.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { harness, expectStatus, type Harness } from './helpers.js';

let h: Harness;
before(async () => {
  h = await harness({ commands: { pass: { cmd: process.execPath, args: ['-e', 'console.log("12 passed")'] }, fail: { cmd: process.execPath, args: ['-e', 'console.error("1 failed"); process.exit(3)'] } } });
});
after(async () => {
  await h.close();
});

test('browser_wait: request, text, element state, timeout', async () => {
  const sid = await h.session({ start_url: h.app.url + '/playground' });
  await h.call('browser_act', { session_id: sid, action: 'click', target: { role: 'button', name: 'Load slow data' }, settle_ms: 0 });
  const req = await h.call('browser_wait', { session_id: sid, for: 'request', url_contains: '/api/slow', timeout_ms: 5000 });
  expectStatus(req, 'success');
  assert.equal(req.request.status, 200);
  expectStatus(await h.call('browser_wait', { session_id: sid, for: 'text', text: 'Slow done', timeout_ms: 3000 }), 'success');
  expectStatus(await h.call('browser_wait', { session_id: sid, for: 'element', target: { role: 'button', name: 'Disabled action' }, state: 'disabled', timeout_ms: 1000 }), 'success');
  const to = await h.call('browser_wait', { session_id: sid, for: 'text', text: 'this text never appears', timeout_ms: 600 });
  expectStatus(to, 'timed_out');
  await h.call('browser_session_close', { session_id: sid });
});

test('browser_batch: steps run in order and stop on failure', async () => {
  const sid = await h.session({ start_url: h.app.url + '/login' });
  const b = await h.call('browser_batch', {
    session_id: sid,
    steps: [
      { tool: 'browser_act', input: { action: 'fill', target: { label: 'Email' }, value: 'test@example.com' } },
      { tool: 'browser_act', input: { action: 'click', target: { role: 'button', name: 'No such button' }, timeout_ms: 500 } },
      { tool: 'browser_act', input: { action: 'fill', target: { label: 'Password' }, value: 'x' } },
    ],
  });
  assert.equal(b.completed_steps, 1);
  assert.notEqual(b.status, 'success', 'a failed step is not hidden by the batch');
  assert.equal(b.results.length, 2, 'stopped after the failing step');
  const nested = await h.call('browser_batch', { session_id: sid, steps: [{ tool: 'browser_session_close', input: {} }] });
  assert.notEqual(nested.results?.[0]?.status ?? nested.status, 'success', 'session lifecycle tools are not allowed inside a batch');
  await h.call('browser_session_close', { session_id: sid });
});

test('browser_trace: CDP metrics, performance trace and Playwright trace artifacts', async () => {
  const sid = await h.session({ start_url: h.app.url + '/playground' });
  const m = await h.call('browser_trace', { session_id: sid, op: 'metrics' });
  expectStatus(m, 'success');
  assert.equal(typeof m.cdp_metrics, 'object', 'real CDP Performance metrics');
  assert.ok(Object.keys(m.cdp_metrics).length > 3);
  for (const kind of ['performance', 'playwright']) {
    expectStatus(await h.call('browser_trace', { session_id: sid, op: 'start', kind }), 'success', kind);
    await h.call('browser_act', { session_id: sid, action: 'click', target: { role: 'button', name: 'Load OK data' } });
    const stop = await h.call('browser_trace', { session_id: sid, op: 'stop', kind });
    expectStatus(stop, 'success', kind);
    assert.ok(stop.artifact.bytes > 1000 && stop.artifact.sha256, `${kind} trace stored as an artifact`);
  }
  await h.call('browser_session_close', { session_id: sid });
});

test('browser_diagnostics: allow-listed command connector, unconnected integrations reported honestly', async () => {
  const sid = await h.session({ permission_level: 'test_mutation' });
  const list = await h.call('browser_diagnostics', { session_id: sid, op: 'list' });
  const db = list.integrations.find((i: any) => i.kind === 'database');
  assert.equal(db.connected, false, 'database is reported as not connected, not faked');
  assert.equal(list.integrations.find((i: any) => i.kind === 'test_runner').connected, true);
  const ok = await h.call('browser_diagnostics', { session_id: sid, op: 'run', connector: 'commands', command: 'pass' });
  expectStatus(ok, 'success');
  assert.equal(ok.verdict, 'PASS');
  assert.ok(ok.artifact_id && ok.evidence_id, 'output stored and linked as evidence');
  const bad = await h.call('browser_diagnostics', { session_id: sid, op: 'run', connector: 'commands', command: 'fail' });
  expectStatus(bad, 'success', 'the tool ran');
  assert.equal(bad.verdict, 'FAIL', 'non-zero exit is a FAIL verdict');
  assert.equal(bad.exit_code, 3);
  const unknown = await h.call('browser_diagnostics', { session_id: sid, op: 'run', connector: 'commands', command: 'rm -rf /' });
  assert.notEqual(unknown.status, 'success', 'only registered command names can run');
  const low = await h.session();
  expectStatus(await h.call('browser_diagnostics', { session_id: low, op: 'run', connector: 'commands', command: 'pass' }), 'blocked_by_policy', 'needs test_mutation');
  for (const s of [sid, low]) await h.call('browser_session_close', { session_id: s });
});

test('tab limit and timezone/locale emulation', async () => {
  const sid = await h.session({ start_url: h.app.url + '/', limits: { max_tabs: 2 }, timezone: 'Asia/Tokyo', locale: 'de-DE' });
  expectStatus(await h.call('browser_tabs', { session_id: sid, op: 'new', url: h.app.url + '/login' }), 'success');
  const third = await h.call('browser_tabs', { session_id: sid, op: 'new', url: h.app.url + '/register' });
  expectStatus(third, 'blocked_by_policy', 'third tab refused');
  assert.equal(third.error.code, 'TAB_LIMIT');
  assert.equal((await h.call('browser_tabs', { session_id: sid, op: 'list' })).tabs.length, 2);
  const tz = await h.svc.manager.get(sid).activeTab().page.evaluate('[Intl.DateTimeFormat().resolvedOptions().timeZone, navigator.language]');
  assert.deepEqual(tz, ['Asia/Tokyo', 'de-DE']);
  await h.call('browser_session_close', { session_id: sid });
});
