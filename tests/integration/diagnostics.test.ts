// Scenarios 8–14: network, failed-API diagnosis, console, screenshots/artifacts, mobile, popups/frames, downloads/uploads.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { chromium } from 'playwright';
import { harness, expectStatus, TEST_USER, type Harness } from './helpers.js';

let h: Harness;
before(async () => {
  h = await harness();
});
after(async () => {
  await h.close();
});

/** Every byte the runtime persisted for a session: timeline + artifacts (unencrypted in tests). */
function persisted(sid: string): string {
  const root = join(h.dataDir, 'sessions', sid);
  let all = readFileSync(join(root, 'events.jsonl'), 'utf8');
  for (const f of readdirSync(join(root, 'artifacts'))) all += readFileSync(join(root, 'artifacts', f)).toString('latin1');
  return all;
}

test('S8 network inspection with redaction of secrets', async () => {
  const sid = await h.session({ start_url: h.app.url + '/playground' });
  const ok = await h.call('browser_act', { session_id: sid, action: 'click', target: { role: 'button', name: 'Load OK data' }, expect: [{ type: 'text', text: 'OK:' }] });
  expectStatus(ok, 'success');
  const req = ok.events.requests.find((r: any) => r.url.endsWith('/api/ok'));
  assert.equal(req?.status, 200, 'request correlated to the action that caused it');

  const list = await h.call('browser_network', { session_id: sid, url_contains: '/api/ok' });
  assert.equal(list.requests.length, 1);
  const detail = await h.call('browser_network', { session_id: sid, op: 'get', request_id: list.requests[0].request_id });
  assert.match(JSON.stringify(detail.request), /message/, 'response body captured for fetch/xhr');
  assert.ok(detail.request.timing || detail.request.duration_ms !== undefined, 'timing captured');

  const sec = await h.call('browser_act', { session_id: sid, action: 'click', target: { role: 'button', name: 'Call secure API' }, expect: [{ type: 'text', text: 'secure ok' }] });
  expectStatus(sec, 'success');
  const sreq = (await h.call('browser_network', { session_id: sid, url_contains: '/api/secure' })).requests[0];
  const sdet = JSON.stringify(await h.call('browser_network', { session_id: sid, op: 'get', request_id: sreq.request_id }));
  assert.ok(!sdet.includes('SUPERSECRET'), 'bearer token not exposed');
  assert.match(sdet, /REDACTED/);
  assert.ok(!sdet.includes('tok_live_') && !sdet.includes('hunter2'), 'secret response fields redacted');
  const summary = await h.call('browser_network', { session_id: sid, op: 'summary' });
  assert.ok(summary.total >= 3 && summary.by_status_class);
  assert.ok(!persisted(sid).includes('SUPERSECRET'), 'secret never written to disk (timeline or artifacts)');
  await h.call('browser_session_close', { session_id: sid });
});

test('S9 failed API diagnosis: UI error correlated with the 500 that caused it', async () => {
  const sid = await h.session({ acceptance_criteria: ['Reports page loads without failed requests'] });
  await h.login(sid);
  const r = await h.call('browser_act', { session_id: sid, action: 'click', target: { role: 'link', name: 'Reports' }, expect: [{ type: 'element', target: { role: 'alert' }, text_contains: 'Failed to load reports' }] });
  expectStatus(r, 'success', 'the expected (failure) UI appeared');
  const failing = r.events.requests.find((q: any) => q.url.endsWith('/api/reports'));
  assert.equal(failing?.status, 500, 'the 500 is attributed to the click');
  const d = await h.call('browser_observe', { session_id: sid, mode: 'diagnostic' });
  assert.match(JSON.stringify(d), /api\/reports/, 'diagnostic observation surfaces the failed request');
  const a = await h.call('browser_assert', { session_id: sid, criterion_id: 'c1', checks: [{ type: 'no_failed_requests' }] });
  assert.equal(a.verdict, 'FAIL', 'failure is a FAIL, not a generic success');
  assert.ok(a.evidence_refs.length > 0, 'verdict linked to evidence');
  const det = await h.call('browser_network', { session_id: sid, op: 'get', request_id: failing.request_id });
  assert.match(JSON.stringify(det.request), /500|error/i);
  await h.call('browser_session_close', { session_id: sid });
});

test('S10 console and page error capture', async () => {
  const sid = await h.session({ start_url: h.app.url + '/playground' });
  const t = await h.call('browser_act', { session_id: sid, action: 'click', target: { role: 'button', name: 'Throw exception' }, settle_ms: 300 });
  expectStatus(t, 'success');
  assert.ok(t.events.page_errors.some((e: any) => /Controlled test exception/.test(e.message)), 'uncaught exception attributed to the action');
  const c = await h.call('browser_act', { session_id: sid, action: 'click', target: { role: 'button', name: 'Log console error' } });
  assert.ok(c.events.console_errors.some((e: any) => /widget failed to render/.test(e.text)));
  const log = await h.call('browser_console', { session_id: sid, level: 'error' });
  assert.ok(log.entries?.length ?? log.messages?.length, JSON.stringify(log).slice(0, 300));
  const a = await h.call('browser_assert', { session_id: sid, checks: [{ type: 'no_console_errors' }] });
  assert.equal(a.verdict, 'FAIL');
  await h.call('browser_session_close', { session_id: sid });
});

test('S11 screenshots, artifacts, password masking and canvas coordinate actions', async () => {
  const sid = await h.session({ start_url: h.app.url + '/login' });
  await h.call('browser_act', { session_id: sid, action: 'fill', target: { label: 'Password' }, value: TEST_USER.password });
  const shot = await h.callRaw('browser_screenshot', { session_id: sid, kind: 'viewport' });
  expectStatus(shot.data, 'success');
  const png = Buffer.from(shot.images![0].base64, 'base64');
  assert.deepEqual([...png.subarray(0, 4)], [0x89, 0x50, 0x4e, 0x47], 'real PNG bytes');
  assert.equal(createHash('sha256').update(png).digest('hex'), shot.data.artifact.sha256, 'artifact hash matches bytes');
  const art = await h.callRaw('browser_artifacts', { session_id: sid, op: 'get', artifact_id: shot.data.artifact.artifact_id });
  assert.equal(art.images![0].base64, shot.images![0].base64, 'artifact retrievable unchanged');

  // Verify the mask with an independent browser: decode the PNG and sample the password box pixels.
  const box = (await h.call('browser_inspect_element', { session_id: sid, target: { label: 'Password' } })).page_bounding_box;
  assert.ok(box, 'password box geometry');
  const b = await chromium.launch();
  const p = await b.newPage();
  await p.setContent(`<img id=i src="data:image/png;base64,${shot.images![0].base64}">`);
  const px = (await p.evaluate(`(async () => { const i = document.getElementById('i'); await i.decode(); const c = document.createElement('canvas'); c.width = i.naturalWidth; c.height = i.naturalHeight; const x = c.getContext('2d'); x.drawImage(i, 0, 0); return Array.from(x.getImageData(${Math.round(box.x + box.width / 2)}, ${Math.round(box.y + box.height / 2)}, 1, 1).data); })()`)) as number[];
  await b.close();
  assert.deepEqual(px.slice(0, 3), [255, 0, 255], 'password field is masked (magenta) in the stored screenshot');

  const full = await h.call('browser_screenshot', { session_id: sid, kind: 'full_page', inline: false });
  expectStatus(full, 'success');
  assert.equal(full.screenshot_id, undefined, 'only viewport screenshots can anchor coordinate actions');

  // Canvas: no DOM targets inside, so use a coordinate click bound to a fresh viewport screenshot.
  await h.call('browser_navigate', { session_id: sid, url: h.app.url + '/playground' });
  await h.call('browser_act', { session_id: sid, action: 'scroll', target: { css: '#cv' } });
  const cv = (await h.call('browser_inspect_element', { session_id: sid, target: { css: '#cv' } })).rect;
  const vs = await h.call('browser_screenshot', { session_id: sid, kind: 'viewport', inline: false });
  const hit = await h.call('browser_act', { session_id: sid, action: 'click', target: { x: cv.x + 285, y: cv.y + 95, screenshot_id: vs.screenshot_id }, expect: [{ type: 'text', text: 'Canvas hit: green square' }] });
  expectStatus(hit, 'success');
  const noShot = await h.call('browser_act', { session_id: sid, action: 'click', target: { x: 10, y: 10 } });
  assert.notEqual(noShot.status, 'success', 'coordinates without a screenshot are refused');
  await h.call('browser_act', { session_id: sid, action: 'scroll', delta_y: -300 });
  const stale = await h.call('browser_act', { session_id: sid, action: 'click', target: { x: cv.x + 285, y: cv.y + 95, screenshot_id: vs.screenshot_id } });
  expectStatus(stale, 'stale_element_reference', 'screenshot taken before the layout changed is stale');
  await h.call('browser_session_close', { session_id: sid });
});

test('S12 mobile emulation and responsive layout', async () => {
  const sid = await h.session({ start_url: h.app.url + '/', device: 'iPhone 13' });
  const obs = await h.call('browser_observe', { session_id: sid, mode: 'interactive' });
  assert.ok(obs.page.viewport.width < 600, `mobile viewport, got ${obs.page.viewport.width}`);
  assert.ok(obs.interactive_elements.some((e: any) => e.name === 'Menu'), 'mobile menu button visible');
  const a = await h.call('browser_assert', { session_id: sid, checks: [{ type: 'no_horizontal_overflow' }, { type: 'element', target: { role: 'button', name: 'Menu' }, state: 'visible' }] });
  assert.equal(a.verdict, 'PASS', JSON.stringify(a.results));

  const desk = await h.call('browser_emulate', { session_id: sid, viewport: { width: 1280, height: 800 } });
  expectStatus(desk, 'success');
  const a2 = await h.call('browser_assert', { session_id: sid, checks: [{ type: 'element', target: { role: 'button', name: 'Menu' }, state: 'hidden' }] });
  assert.equal(a2.verdict, 'PASS', 'menu button hidden on desktop width');
  const slow = await h.call('browser_emulate', { session_id: sid, network: { latency_ms: 200, download_kbps: 500, upload_kbps: 500 }, cpu_throttle: 2 });
  expectStatus(slow, 'success');
  assert.ok(slow.applied.length >= 2, JSON.stringify(slow));
  await h.call('browser_session_close', { session_id: sid });
});

test('S13 popups and frames (same- and cross-origin)', async () => {
  const sid = await h.session({ start_url: h.app.url + '/playground' });
  const pop = await h.call('browser_act', { session_id: sid, action: 'click', target: { role: 'button', name: 'Open popup' } });
  expectStatus(pop, 'success');
  assert.equal(pop.events.popups.length, 1, 'popup attributed to the click');
  const tabs = await h.call('browser_tabs', { session_id: sid, op: 'list' });
  const popup = tabs.tabs.find((t: any) => t.url.endsWith('/popup'));
  assert.ok(popup?.opener_tab_id, 'popup knows its opener');
  await h.call('browser_tabs', { session_id: sid, op: 'select', tab_id: popup.tab_id });
  expectStatus(await h.call('browser_act', { session_id: sid, action: 'click', target: { role: 'button', name: 'Notify opener' } }), 'success');
  await h.call('browser_tabs', { session_id: sid, op: 'select', tab_id: popup.opener_tab_id });
  const a = await h.call('browser_assert', { session_id: sid, checks: [{ type: 'text', text: 'Popup says: hello from popup' }] });
  assert.equal(a.verdict, 'PASS');

  const obs = await h.call('browser_observe', { session_id: sid, mode: 'summary' });
  const frames = JSON.stringify(obs.representations?.frames ?? obs);
  assert.match(frames, /frame-inner/, 'same-origin frame listed');
  const net = await h.call('browser_network', { session_id: sid, url_contains: '/xframe' });
  assert.match(JSON.stringify(net.requests), /blocked by policy/, 'cross-origin frame outside the allow-list is blocked, and says so');
  await h.call('browser_session_close', { session_id: sid });

  // With the other origin allowed, the cross-origin frame loads and is addressable by frame.
  const sid2 = await h.session({ start_url: h.app.url + '/playground', allowed_origins: [h.app.url, h.app.otherUrl] });
  const o2 = await h.call('browser_observe', { session_id: sid2, mode: 'interactive', max_elements: 200 });
  const xf = o2.representations.frames.find((f: any) => f.url.includes('/xframe'));
  assert.ok(xf, 'cross-origin frame present');
  await h.call('browser_session_close', { session_id: sid2 });
});

test('S14 downloads and task-scoped uploads', async () => {
  const sid = await h.session({ start_url: h.app.url + '/playground', permission_level: 'test_mutation' });
  const dl = await h.call('browser_act', { session_id: sid, action: 'click', target: { role: 'link', name: 'Download CSV report' }, settle_ms: 800 });
  expectStatus(dl, 'success');
  assert.equal(dl.events.downloads.length, 1, JSON.stringify(dl.events));
  const d = dl.events.downloads[0];
  assert.ok(d.artifact_id && d.bytes > 0 && /report\.csv/.test(d.filename));
  const text = await h.call('browser_artifacts', { session_id: sid, op: 'get', artifact_id: d.artifact_id });
  assert.match(text.text ?? Buffer.from(text.base64 ?? '', 'base64').toString(), /,/, 'CSV content stored');
  const gen = await h.call('browser_act', { session_id: sid, action: 'click', target: { role: 'button', name: 'Generate file' }, settle_ms: 800 });
  assert.equal(gen.events.downloads[0]?.filename, 'generated.csv');
  const a = await h.call('browser_assert', { session_id: sid, checks: [{ type: 'download', filename_contains: 'generated', min_bytes: 5 }] });
  assert.equal(a.verdict, 'PASS');

  const st = await h.call('browser_files', { session_id: sid, op: 'stage', name: 'note.txt', content_text: 'hello upload' });
  expectStatus(st, 'success');
  const up = await h.call('browser_act', { session_id: sid, action: 'upload', target: { label: 'Attachment' }, files: ['note.txt'], expect: [{ type: 'text', text: 'Selected note.txt (12 bytes)' }] });
  expectStatus(up, 'success');
  const trav = await h.call('browser_act', { session_id: sid, action: 'upload', target: { label: 'Attachment' }, files: ['../../../../etc/passwd'] });
  expectStatus(trav, 'blocked_by_policy', 'path traversal');
  const abs = await h.call('browser_act', { session_id: sid, action: 'upload', target: { label: 'Attachment' }, files: ['/etc/passwd'] });
  expectStatus(abs, 'blocked_by_policy', 'absolute path');
  const evil = await h.call('browser_files', { session_id: sid, op: 'stage', name: '../escape.txt', content_text: 'x' });
  assert.ok(evil.status !== 'success' || !String(evil.name).includes('..'), 'staged names cannot escape the sandbox');
  await h.call('browser_session_close', { session_id: sid });
});
