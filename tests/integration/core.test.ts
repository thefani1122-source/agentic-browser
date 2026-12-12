// Scenarios 1–7 of the acceptance suite, against real Chromium and the controlled test app.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { harness, expectStatus, type Harness } from './helpers.js';

let h: Harness;
before(async () => {
  h = await harness();
});
after(async () => {
  await h.close();
});

test('S1 navigation and tabs', async () => {
  const sid = await h.session();
  const nav = await h.call('browser_navigate', { session_id: sid, url: h.app.url + '/' });
  expectStatus(nav, 'success');
  assert.equal(nav.http_status, 200);

  // "Playground" appears twice (site nav and body): the runtime must refuse to guess.
  const amb = await h.call('browser_act', { session_id: sid, action: 'click', target: { role: 'link', name: 'Playground' } });
  expectStatus(amb, 'ambiguous_target');
  const click = await h.call('browser_act', { session_id: sid, action: 'click', target: { ref: amb.candidates[1].element_id }, expect: [{ type: 'url', contains: '/playground' }] });
  expectStatus(click, 'success');
  assert.ok(click.events.navigations.some((n: any) => n.url.endsWith('/playground')), 'navigation correlated to the click');

  expectStatus(await h.call('browser_navigate', { session_id: sid, op: 'back' }), 'success');
  assert.equal((await h.call('browser_session_inspect', { session_id: sid })).tabs[0].url, h.app.url + '/');

  const nt = await h.call('browser_tabs', { session_id: sid, op: 'new', url: h.app.url + '/login' });
  expectStatus(nt, 'success');
  const list = await h.call('browser_tabs', { session_id: sid, op: 'list' });
  assert.equal(list.tabs.length, 2);
  assert.equal(list.tabs.find((t: any) => t.active).url, h.app.url + '/login', 'new tab becomes active');
  const first = list.tabs.find((t: any) => !t.active).tab_id;
  expectStatus(await h.call('browser_tabs', { session_id: sid, op: 'select', tab_id: first }), 'success');
  expectStatus(await h.call('browser_tabs', { session_id: sid, op: 'close', tab_id: list.tabs.find((t: any) => t.url.endsWith('/login')).tab_id }), 'success');
  assert.equal((await h.call('browser_tabs', { session_id: sid, op: 'list' })).tabs.length, 1);

  // Navigation outside the allow-list is refused before the browser goes there.
  const out = await h.call('browser_navigate', { session_id: sid, url: 'https://example.com/' });
  expectStatus(out, 'blocked_by_policy');
  // A redirect to a disallowed origin is caught too.
  // A server redirect (single and chained) to a disallowed origin is blocked before the browser sends
  // the request, even though Playwright's route handler never sees redirect hops.
  const hits = () => h.app.state.requestLog.filter((p: string) => p.startsWith('/xframe')).length;
  const before = hits();
  const one = `${h.app.url}/redirect-out?to=${encodeURIComponent(h.app.otherUrl + '/xframe')}`;
  for (const url of [one, `${h.app.url}/redirect-out?to=${encodeURIComponent(one)}`]) {
    const redir = await h.call('browser_navigate', { session_id: sid, url });
    expectStatus(redir, 'blocked_by_policy', 'redirect off the allow-list');
    assert.match(redir.error.message, /not on the allow-list/);
  }
  assert.equal(hits(), before, 'the disallowed origin never received a request');
  // The tab stays usable afterwards (no stale error-page commit interrupting the next navigation).
  expectStatus(await h.call('browser_navigate', { session_id: sid, url: h.app.url + '/app' }), 'success', 'allowed redirect after a block');
  await h.call('browser_session_close', { session_id: sid });
});

test('S2 element discovery: inventory, refs, hidden/disabled, shadow DOM, frames', async () => {
  const sid = await h.session({ start_url: h.app.url + '/playground' });
  const obs = await h.call('browser_observe', { session_id: sid, mode: 'interactive', max_elements: 200 });
  expectStatus(obs, 'success');
  const els: any[] = obs.interactive_elements;
  const by = (name: string) => els.find((e) => e.name === name);
  assert.ok(by('Enabled action')?.element_id, 'enabled button listed with a ref');
  assert.equal(by('Disabled action')?.enabled, false, 'disabled state reported');
  assert.equal(by('Hidden action'), undefined, 'display:none excluded by default');
  assert.ok(by('Covered action')?.obscured_by, 'covered element reports what covers it');
  assert.ok(by('Shadow button')?.in_shadow_dom, 'open shadow DOM traversed');
  const frameInput = els.find((e) => e.name === 'Frame input');
  assert.ok(frameInput && frameInput.frame_id !== els[0].frame_id && /^f\d+e\d+$/.test(frameInput.element_id), 'same-origin iframe elements listed with frame-prefixed refs');
  assert.equal(els.filter((e) => e.name === 'Remove').length, 2, 'duplicates both listed');
  assert.ok(obs.trust?.page_content === 'untrusted' || JSON.stringify(obs).includes('untrusted'), 'page content labelled untrusted');

  const hidden = await h.call('browser_observe', { session_id: sid, mode: 'interactive', include_hidden: true, max_elements: 200 });
  assert.ok(hidden.interactive_elements.some((e: any) => e.name === 'Hidden action' && e.visible === false), 'hidden listed on request');

  const find = await h.call('browser_find', { session_id: sid, description: 'shadow button' });
  expectStatus(find, 'success');
  assert.equal(find.candidates[0].name, 'Shadow button');

  const summary = await h.call('browser_observe', { session_id: sid, mode: 'summary' });
  assert.ok(JSON.stringify(summary).length < 30_000, 'summary stays compact');
  await h.call('browser_session_close', { session_id: sid });
});

test('S3 semantic interactions: fill/type/press/select/check/hover/shadow/frame/dialogs', async () => {
  const sid = await h.session({ start_url: h.app.url + '/playground' });
  expectStatus(await h.call('browser_act', { session_id: sid, action: 'fill', target: { label: 'Shadow input' }, value: 'hi' }), 'success');
  const sh = await h.call('browser_act', { session_id: sid, action: 'click', target: { role: 'button', name: 'Shadow button' }, expect: [{ type: 'text', text: 'Shadow clicked with: hi' }] });
  expectStatus(sh, 'success');

  expectStatus(await h.call('browser_act', { session_id: sid, action: 'type', target: { label: 'Frame input' }, value: 'framed' }), 'success');
  expectStatus(await h.call('browser_act', { session_id: sid, action: 'click', target: { role: 'button', name: 'Frame submit' }, expect: [{ type: 'text', text: 'Frame got: framed' }] }), 'success');

  // Dialogs: default dismiss for confirm, armed accept, prompt text.
  const conf = await h.call('browser_act', { session_id: sid, action: 'click', target: { role: 'button', name: 'Ask confirm' }, expect: [{ type: 'text', text: 'cancelled' }] });
  expectStatus(conf, 'success');
  assert.equal(conf.events.dialogs[0].type, 'confirm');
  expectStatus(await h.call('browser_act', { session_id: sid, action: 'handle_dialog', accept: true }), 'success');
  expectStatus(await h.call('browser_act', { session_id: sid, action: 'click', target: { role: 'button', name: 'Ask confirm' }, expect: [{ type: 'text', text: 'confirmed' }] }), 'success');
  expectStatus(await h.call('browser_act', { session_id: sid, action: 'handle_dialog', accept: true, prompt_text: 'Robo' }), 'success');
  expectStatus(await h.call('browser_act', { session_id: sid, action: 'click', target: { role: 'button', name: 'Ask prompt' }, expect: [{ type: 'text', text: 'nickname: Robo' }] }), 'success');

  expectStatus(await h.call('browser_act', { session_id: sid, action: 'hover', target: { role: 'button', name: 'Enabled action' } }), 'success');
  expectStatus(await h.call('browser_act', { session_id: sid, action: 'scroll', delta_y: 600 }), 'success');

  await h.call('browser_navigate', { session_id: sid, url: h.app.url + '/register' });
  expectStatus(await h.call('browser_act', { session_id: sid, action: 'select', target: { label: 'Plan' }, value: 'team' }), 'success');
  expectStatus(await h.call('browser_act', { session_id: sid, action: 'check', target: { label: 'I accept the terms' } }), 'success');
  const st = await h.call('browser_inspect_element', { session_id: sid, target: { label: 'I accept the terms' } });
  assert.equal(st.checked, true);
  expectStatus(await h.call('browser_act', { session_id: sid, action: 'fill', target: { label: 'Full name' }, value: 'Ann' }), 'success');
  expectStatus(await h.call('browser_act', { session_id: sid, action: 'press', key: 'Control+A' }), 'success');
  expectStatus(await h.call('browser_act', { session_id: sid, action: 'press', key: 'Backspace' }), 'success');
  const empty = await h.call('browser_inspect_element', { session_id: sid, target: { label: 'Full name' } });
  assert.equal(empty.value, '', 'Control+A, Backspace cleared the field');
  const filled = await h.call('browser_act', { session_id: sid, action: 'type', target: { label: 'Full name' }, value: 'Bo' });
  expectStatus(filled, 'success');
  assert.equal((await h.call('browser_inspect_element', { session_id: sid, target: { label: 'Full name' } })).value, 'Bo');
  await h.call('browser_session_close', { session_id: sid });
});

test('S4 form submission with client and server validation', async () => {
  const sid = await h.session({ start_url: h.app.url + '/login' });
  await h.call('browser_act', { session_id: sid, action: 'fill', target: { label: 'Email' }, value: 'test@example.com' });
  await h.call('browser_act', { session_id: sid, action: 'fill', target: { label: 'Password' }, value: 'wrong-password' });
  const bad = await h.call('browser_act', { session_id: sid, action: 'click', target: { role: 'button', name: 'Sign in' }, expect: [{ type: 'url', contains: '/app' }], expect_timeout_ms: 1500 });
  expectStatus(bad, 'failed', 'wrong password must not look like success');
  assert.equal(bad.error.code, 'POSTCONDITION_NOT_MET');
  assert.ok(bad.events.requests.some((r: any) => r.url.endsWith('/api/login') && r.status === 401), 'the 401 is correlated to the click');
  const alert = await h.call('browser_assert', { session_id: sid, checks: [{ type: 'element', target: { role: 'alert' }, state: 'visible' }] });
  assert.equal(alert.verdict, 'PASS');
  assert.ok(!JSON.stringify(bad).includes('wrong-password'), 'typed password is not echoed back');

  // Registration: client-side validation errors first, then success. "Sign up" is a data mutation.
  const reg = await h.session({ start_url: h.app.url + '/register', permission_level: 'test_mutation', side_effect_policy: 'test-data-only' });
  await h.call('browser_act', { session_id: reg, action: 'fill', target: { label: 'Email' }, value: 'not-an-email' });
  const invalid = await h.call('browser_act', { session_id: reg, action: 'click', target: { role: 'button', name: 'Sign up' } });
  expectStatus(invalid, 'success', 'the click itself succeeds');
  assert.equal(invalid.risk, 'mutation');
  const errs = await h.call('browser_extract', { session_id: reg, include: ['lists'] });
  assert.match(JSON.stringify(errs), /email/i, 'validation errors are visible');
  for (const [label, value] of [['Full name', 'Ann Agent'], ['Email', 'ann@example.com'], ['Password', 'longenough1'], ['Confirm password', 'longenough1']]) {
    expectStatus(await h.call('browser_act', { session_id: reg, action: 'fill', target: { label }, value }), 'success', label);
  }
  await h.call('browser_act', { session_id: reg, action: 'check', target: { label: 'I accept the terms' } });
  const ok = await h.call('browser_act', { session_id: reg, action: 'click', target: { role: 'button', name: 'Sign up' }, expect: [{ type: 'text', text: 'Account created for ann@example.com' }] });
  expectStatus(ok, 'success');
  assert.ok(ok.events.requests.some((r: any) => r.method === 'POST' && r.url.includes('/api/register')));

  // At "interact" level the same mutation is refused.
  const ro = await h.session({ start_url: h.app.url + '/register', permission_level: 'interact' });
  const refused = await h.call('browser_act', { session_id: ro, action: 'click', target: { role: 'button', name: 'Sign up' } });
  expectStatus(refused, 'blocked_by_policy');
  for (const s of [sid, reg, ro]) await h.call('browser_session_close', { session_id: s });
});

test('S5 disabled, invisible, covered and moving targets', async () => {
  const sid = await h.session({ start_url: h.app.url + '/playground' });
  const dis = await h.call('browser_act', { session_id: sid, action: 'click', target: { role: 'button', name: 'Disabled action' }, timeout_ms: 1500 });
  assert.notEqual(dis.status, 'success');
  assert.match(dis.error.code, /DISABLED/);

  const hid = await h.call('browser_act', { session_id: sid, action: 'click', target: { role: 'button', name: 'Hidden action' }, timeout_ms: 1500 });
  assert.notEqual(hid.status, 'success');
  assert.match(hid.error.code, /NOT_VISIBLE|NOT_FOUND/);

  const cov = await h.call('browser_act', { session_id: sid, action: 'click', target: { role: 'button', name: 'Covered action' }, timeout_ms: 1500 });
  assert.notEqual(cov.status, 'success');
  assert.equal(cov.error.code, 'ELEMENT_OBSCURED');
  const noReason = await h.call('browser_act', { session_id: sid, action: 'click', target: { role: 'button', name: 'Covered action' }, force: true });
  assert.notEqual(noReason.status, 'success', 'force requires a reason');
  const out = await h.call('browser_extract', { session_id: sid, include: ['landmarks'] });
  assert.ok(!JSON.stringify(out).includes('COVERED CLICKED') && !JSON.stringify(out).includes('HIDDEN CLICKED'), 'nothing was clicked through');

  const mov = await h.call('browser_act', { session_id: sid, action: 'click', target: { role: 'button', name: 'Moving action' }, timeout_ms: 2500 });
  // Playwright waits for a stable box; an infinitely animated element never stabilises. Either outcome must be reported honestly.
  if (mov.status === 'success') {
    const a = await h.call('browser_assert', { session_id: sid, checks: [{ type: 'text', text: 'MOVING CLICKED' }] });
    assert.equal(a.verdict, 'PASS', 'success must mean the click landed');
  } else {
    assert.match(mov.error.code, /NOT_STABLE|TIMEOUT|OBSCURED/);
  }
  await h.call('browser_session_close', { session_id: sid });
});

test('S6 stale references and ambiguous targets', async () => {
  // "Remove" is delete-like: allowed as a mutation only in a declared test environment.
  const sid = await h.session({ start_url: h.app.url + '/playground', permission_level: 'test_mutation', side_effect_policy: 'test-data-only' });
  const obs = await h.call('browser_observe', { session_id: sid, mode: 'interactive', max_elements: 200 });
  const v1 = obs.interactive_elements.find((e: any) => e.name === 'Version 1');
  expectStatus(await h.call('browser_act', { session_id: sid, action: 'click', target: { ref: v1.element_id } }), 'success');
  const again = await h.call('browser_act', { session_id: sid, action: 'click', target: { ref: v1.element_id } });
  expectStatus(again, 'stale_element_reference', 'replaced node is detected as stale, not silently re-targeted');
  assert.ok(again.error.hint, 'recovery hint provided');
  const unknown = await h.call('browser_act', { session_id: sid, action: 'click', target: { ref: 'e999999' } });
  expectStatus(unknown, 'stale_element_reference');

  const amb = await h.call('browser_act', { session_id: sid, action: 'click', target: { role: 'button', name: 'Remove' } });
  expectStatus(amb, 'ambiguous_target');
  assert.equal(amb.candidates.length, 2);
  assert.ok(amb.candidates.every((c: any) => c.element_id), 'candidates carry refs to disambiguate');
  expectStatus(await h.call('browser_act', { session_id: sid, action: 'click', target: { ref: amb.candidates[1].element_id }, expect: [{ type: 'text', text: 'second delete' }] }), 'success');
  expectStatus(await h.call('browser_act', { session_id: sid, action: 'click', target: { role: 'button', name: 'Remove', nth: 0 }, expect: [{ type: 'text', text: 'first delete' }] }), 'success');

  const nf = await h.call('browser_act', { session_id: sid, action: 'click', target: { role: 'button', name: 'No such button' }, timeout_ms: 800 });
  assert.equal(nf.error.code, 'TARGET_NOT_FOUND');
  await h.call('browser_session_close', { session_id: sid });
});

test('S7 SPA navigation and data mutation inside the app', async () => {
  const sid = await h.session({ permission_level: 'test_mutation', side_effect_policy: 'test-data-only' });
  await h.login(sid);
  const before = h.app.state.items.length;
  const go = await h.call('browser_act', { session_id: sid, action: 'click', target: { role: 'link', name: 'Items' }, expect: [{ type: 'url', contains: '/app/items' }, { type: 'text', text: 'New item title' }] });
  expectStatus(go, 'success');
  assert.ok(!go.events.requests.some((r: any) => r.resource_type === 'document'), 'client-side route change: no document load');

  await h.call('browser_act', { session_id: sid, action: 'fill', target: { label: 'New item title' }, value: 'Agent item' });
  const add = await h.call('browser_act', { session_id: sid, action: 'click', target: { role: 'button', name: 'Add item' }, expect: [{ type: 'element', target: { role: 'button', name: 'Delete Agent item' } }] });
  expectStatus(add, 'success');
  assert.equal(h.app.state.items.length, before + 1, 'backend state actually changed');

  // Re-rendered list: refs captured before "Regenerate list" go stale.
  const obs = await h.call('browser_observe', { session_id: sid, mode: 'interactive' });
  const del = obs.interactive_elements.find((e: any) => e.name === 'Delete Agent item');
  expectStatus(await h.call('browser_act', { session_id: sid, action: 'click', target: { role: 'button', name: 'Regenerate list' } }), 'success');
  expectStatus(await h.call('browser_act', { session_id: sid, action: 'click', target: { ref: del.element_id } }), 'stale_element_reference');

  expectStatus(await h.call('browser_navigate', { session_id: sid, op: 'back' }), 'success');
  const a = await h.call('browser_assert', { session_id: sid, checks: [{ type: 'url', matches: '/app$' }, { type: 'text', text: 'Signed in as' }] });
  assert.equal(a.verdict, 'PASS', JSON.stringify(a.results));
  await h.call('browser_session_close', { session_id: sid });
});
