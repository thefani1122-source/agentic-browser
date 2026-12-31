import { test } from 'node:test';
import assert from 'node:assert/strict';
import { OriginPolicy, isPrivateAddress, matchesOriginEntry } from '../../src/policy/origin.js';
import { classifyRisk } from '../../src/policy/risk.js';
import { ApprovalManager } from '../../src/policy/approvals.js';
import { capLevel, requiredLevel, SessionPolicy, DEFAULT_POLICY } from '../../src/policy/policy.js';

test('private address detection covers v4, v6 and mapped forms', () => {
  for (const ip of ['127.0.0.1', '10.1.2.3', '172.16.0.1', '172.31.255.255', '192.168.1.1', '169.254.169.254', '0.0.0.0', '100.64.0.1', '::1', 'fe80::1', 'fc00::1', '::ffff:127.0.0.1']) {
    assert.equal(isPrivateAddress(ip), true, ip);
  }
  for (const ip of ['8.8.8.8', '172.32.0.1', '1.1.1.1', '2606:4700::1111']) assert.equal(isPrivateAddress(ip), false, ip);
});

test('origin entries: exact, default ports, wildcard subdomains, ws mapping', () => {
  assert.ok(matchesOriginEntry(new URL('https://app.example.com/x'), 'https://app.example.com'));
  assert.ok(matchesOriginEntry(new URL('https://app.example.com:443/x'), 'https://app.example.com'));
  assert.ok(!matchesOriginEntry(new URL('http://app.example.com/x'), 'https://app.example.com'));
  assert.ok(!matchesOriginEntry(new URL('https://app.example.com.evil.net/'), 'https://app.example.com'));
  assert.ok(matchesOriginEntry(new URL('https://a.b.example.com/'), 'https://*.example.com'));
  assert.ok(!matchesOriginEntry(new URL('https://notexample.com/'), 'https://*.example.com'));
  assert.ok(matchesOriginEntry(new URL('wss://app.example.com/socket'), 'https://app.example.com'));
});

test('origin policy: allow-list, private network, metadata, schemes', async () => {
  const p = new OriginPolicy({ allowed_origins: ['http://127.0.0.1:4300'], block_private_network: true, subresources: 'same_as_navigation' });
  assert.equal(p.checkSync('http://127.0.0.1:4300/login', 'navigation')?.allowed, true);
  assert.equal(p.checkSync('http://127.0.0.1:4301/', 'navigation')?.allowed, false, 'other port on loopback is a different origin');
  assert.equal(p.checkSync('http://169.254.169.254/latest/meta-data', 'navigation')?.allowed, false);
  assert.equal(p.checkSync('file:///etc/passwd', 'navigation')?.allowed, false);
  assert.equal(p.checkSync('chrome://settings', 'navigation')?.allowed, false);
  assert.equal(p.checkSync('javascript:alert(1)', 'navigation')?.allowed, false);
  assert.equal(p.checkSync('about:blank', 'navigation')?.allowed, true);
  assert.equal(p.checkSync('https://example.com/', 'navigation')?.allowed, false);

  const open = new OriginPolicy({ allowed_origins: ['*'], block_private_network: true, subresources: 'allow_public' });
  assert.equal(open.checkSync('http://10.0.0.5/', 'navigation')?.allowed, false, '* never includes private ranges');
  assert.equal(open.checkSync('http://localhost:8080/', 'navigation')?.allowed, false);
  assert.equal(open.checkSync('http://169.254.169.254/', 'navigation')?.allowed, false);
  assert.equal((await open.check('http://localhost.localdomain.invalid/', 'navigation')).allowed, false, 'DNS failure fails closed (the old fail-open behaviour was a vulnerability)');

  const meta = new OriginPolicy({ allowed_origins: ['http://169.254.169.254'], block_private_network: false, subresources: 'allow_public' });
  assert.equal(meta.checkSync('http://169.254.169.254/', 'navigation')?.allowed, false, 'metadata stays denied even when listed');
});

test('risk classification', () => {
  const r = (labels: string[], extra: Partial<Parameters<typeof classifyRisk>[0]> = {}) => classifyRisk({ action: 'click', labels, side_effect_policy: 'real-world', ...extra }).risk;
  assert.equal(r(['Buy now']), 'external');
  assert.equal(r(['Send message']), 'external');
  assert.equal(r(['Delete account']), 'external');
  assert.equal(r(['Save changes']), 'mutation');
  assert.equal(r(['Remove'], { side_effect_policy: 'test-data-only' }), 'mutation');
  assert.equal(r(['Remove'], { side_effect_policy: 'real-world' }), 'external');
  assert.equal(r(['Next page']), 'interaction');
  assert.equal(classifyRisk({ action: 'scroll', labels: [], side_effect_policy: 'real-world' }).risk, 'interaction');
  assert.equal(classifyRisk({ action: 'hover', labels: ['Buy now'], side_effect_policy: 'real-world' }).risk, 'interaction', 'hovering a buy button is not external');
  assert.equal(classifyRisk({ action: 'fill', labels: ['Delete account confirmation'], side_effect_policy: 'real-world' }).risk, 'interaction', 'filling never submits');
  assert.equal(r(['Next'], { declared: 'external' }), 'external', 'declared risk can raise');
  assert.equal(r(['Buy now'], { declared: 'none' }), 'external', 'declared risk cannot lower');
  // A text field inside a purchase form: pressing Enter submits the form (the engine maps non-Enter keys to "type").
  assert.equal(classifyRisk({ action: 'press', labels: ['Card number'], element: { tag: 'input', inForm: true, formSubmitLabels: ['Pay now'] }, side_effect_policy: 'real-world' }).risk, 'external');
  assert.equal(classifyRisk({ action: 'type', labels: ['Card number'], element: { tag: 'input', inForm: true, formSubmitLabels: ['Pay now'] }, side_effect_policy: 'real-world' }).risk, 'interaction');
});

test('permission levels and ceilings', () => {
  assert.deepEqual(capLevel('external_side_effects', 'test_mutation'), { level: 'test_mutation', capped: true });
  assert.deepEqual(capLevel('observe', 'test_mutation'), { level: 'observe', capped: false });
  assert.equal(requiredLevel('external'), 'external_side_effects');
  assert.equal(requiredLevel('mutation'), 'test_mutation');
  const p = new SessionPolicy({ ...DEFAULT_POLICY, level: 'interact' });
  assert.equal(p.allows('interaction'), true);
  assert.equal(p.allows('mutation'), false);
});

test('approvals are bound to the exact action, single-use, and session-scoped', () => {
  const m = new ApprovalManager();
  const base = { session_id: 's1', page_url: 'http://shop.test/cart?x=1', action: 'click', target: { role: 'button', name: 'Buy now' }, resolved: { role: 'button', name: 'Buy now', tag: 'button' } };
  const a = m.request({ ...base, task_id: 't', summary: 'buy', risk_reasons: ['payment'] });
  assert.equal(m.request({ ...base, task_id: 't', summary: 'buy', risk_reasons: [] }).approval_id, a.approval_id, 'identical pending requests are deduplicated');
  assert.equal(m.consume(a.approval_id, base).ok, false, 'pending cannot be consumed');
  m.decide(a.approval_id, 'approved', 'operator');
  assert.equal(m.consume(a.approval_id, { ...base, session_id: 's2' }).ok, false, 'other session');
  assert.equal(m.consume(a.approval_id, { ...base, resolved: { ...base.resolved, name: 'Buy 100 now' } }).ok, false, 'different target');
  assert.equal(m.consume(a.approval_id, { ...base, page_url: 'http://shop.test/other' }).ok, false, 'different page');
  assert.equal(m.consume(a.approval_id, { ...base, page_url: 'http://shop.test/cart?x=2' }).ok, true, 'query string does not matter');
  assert.equal(m.consume(a.approval_id, base).ok, false, 'single use');
  assert.throws(() => m.decide(a.approval_id, 'approved', 'operator'), 'consumed approvals cannot be re-decided');

  const typed = m.request({ ...base, action: 'fill', value: 'hello', task_id: 't', summary: 'fill', risk_reasons: [] });
  m.decide(typed.approval_id, 'approved', 'op');
  assert.equal(m.consume(typed.approval_id, { ...base, action: 'fill', value: 'HELLO' }).ok, false, 'value is bound');

  const short = new ApprovalManager(1);
  const e = short.request({ ...base, task_id: 't', summary: 's', risk_reasons: [] });
  const until = Date.now() + 5;
  while (Date.now() < until) {
    /* wait past ttl */
  }
  assert.equal(short.get(e.approval_id)?.status, 'expired');
});

test('allow_loopback opens this machine and nothing else', async () => {
  const cfg = { ...DEFAULT_POLICY, allowed_origins: ['*'], private_origins: [], allow_loopback: true };
  const p = new SessionPolicy(cfg, { name: 'fixed', resolve: async () => ['10.0.0.9'] });
  assert.deepEqual((await p.origin.checkDestination('localhost', 5173, ['http:'])).addresses, ['127.0.0.1', '::1'], 'no lookup for localhost');
  assert.equal((await p.origin.check('http://127.0.0.1:4310/', 'navigation')).allowed, true);
  assert.equal((await p.origin.check('ws://localhost:4310/', 'subresource')).allowed, true);
  for (const u of ['http://10.0.0.5/', 'http://192.168.1.1/', 'http://169.254.169.254/', 'http://looks-public.example/']) assert.equal((await p.origin.check(u, 'navigation')).allowed, false, u);
  assert.equal((await p.origin.checkDestination('192.168.1.1', 80, ['http:'])).allowed, false);
  assert.equal(p.isTestOrigin('http://localhost:3000/api'), true, 'the write guard leaves it alone');
  assert.equal(p.isTestOrigin('https://shop.example.com/'), false);
  const off = new SessionPolicy({ ...cfg, allow_loopback: false }, { name: 'fixed', resolve: async () => ['127.0.0.1'] });
  assert.equal((await off.origin.check('http://localhost:3000/', 'navigation')).allowed, false);
  assert.equal(off.isTestOrigin('http://localhost:3000/'), false);
});
