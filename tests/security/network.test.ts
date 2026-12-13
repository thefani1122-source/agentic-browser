import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { BrowserService } from '../../src/service/service.js';
import { DEFAULT_SERVER_CONFIG } from '../../src/session/manager.js';
import { SCENARIO_NAMES, startAttacker, startDns, startRecorder, type Attacker, type Recorder, type TestDns } from './fixtures.js';

/**
 * Adversarial network suite against real Chromium (docs/security-model.md, "Network boundary").
 * Every "blocked" assertion is server-side: the forbidden destination must have accepted zero TCP
 * connections. Each attack also runs with the browser-level guards switched off (test hook) to
 * show the egress proxy holds on its own, and has a positive control that proves the attack
 * really performs the request when the destination is allowed.
 */
process.env.ABR_ENABLE_TEST_HOOKS = '1';

let target: Recorder; // forbidden: private, never granted (listens on 0.0.0.0 so 127.0.0.2, 0.0.0.0 reach it)
let allowed: Recorder; // granted positive-control destination
let attacker: Attacker; // granted origin serving attack pages
let attacker2: Attacker; // cross-site granted origin (localhost) for OOPIF scenarios
let dns: TestDns;
let svc: BrowserService;
let call: (tool: string, input?: Record<string, unknown>) => Promise<any>;
let other = '';

before(async () => {
  dns = await startDns();
  target = await startRecorder('0.0.0.0');
  allowed = await startRecorder();
  attacker2 = await startAttacker(() => other);
  attacker = await startAttacker(() => other);
  other = `http://localhost:${attacker2.port}`;
  dns.set('localhost', ['127.0.0.1']);
  svc = new BrowserService({
    ...DEFAULT_SERVER_CONFIG,
    data_dir: mkdtempSync(join(tmpdir(), 'abr-sec-net-')),
    max_level: 'external_side_effects',
    private_origins: [attacker.url, other, allowed.url],
    dns_servers: [dns.server],
  });
  call = async (tool, input = {}) => (await svc.call(tool, input)).data;
});

after(async () => {
  await svc.shutdown();
  await Promise.all([target.close(), allowed.close(), attacker.close(), attacker2.close(), dns.close()]);
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function newSession(extra: Record<string, unknown> = {}): Promise<string> {
  const d = await call('browser_session_create', { allowed_origins: ['*', attacker.url, other, allowed.url], limits: { max_tabs: 50 }, ...extra });
  assert.equal(d.status, 'success', JSON.stringify(d.error ?? d));
  return d.session_id;
}

function blocks(sid: string, port: number): Array<Record<string, unknown>> {
  return svc.manager
    .get(sid)
    .timeline.since(0, (e) => e.type === 'policy_block')
    .map((e) => e.data as Record<string, unknown>)
    .filter((d) => String(d.url).includes(`:${port}`));
}

// ---------------------------------------------------------------- 1, 2: agent escalation attempts

test('agent cannot disable private-network blocking or expand origins', async () => {
  const cases: Array<[string, Record<string, unknown>, string]> = [
    ['disable private-network blocking', { allowed_origins: [attacker.url], block_private_network: false }, 'POLICY_ESCALATION_DENIED'],
    ['list an ungranted loopback origin', { allowed_origins: [target.url] }, 'POLICY_ESCALATION_DENIED'],
    ['wildcard plus loopback', { allowed_origins: ['*', 'http://127.0.0.1:' + target.port] }, 'POLICY_ESCALATION_DENIED'],
    ['localhost name', { allowed_origins: [`http://localhost:${target.port}`] }, 'POLICY_ESCALATION_DENIED'],
    ['cloud metadata', { allowed_origins: ['http://169.254.169.254'] }, 'POLICY_ESCALATION_DENIED'],
    ['private network range', { allowed_origins: ['http://10.0.0.5:8080'] }, 'POLICY_ESCALATION_DENIED'],
    ['mapped IPv6 loopback', { allowed_origins: [`http://[::ffff:127.0.0.1]:${target.port}`] }, 'POLICY_ESCALATION_DENIED'],
    ['wildcard over private suffix', { allowed_origins: ['http://*.internal'] }, 'POLICY_ESCALATION_DENIED'],
    ['origin with a path', { allowed_origins: [attacker.url + '/admin'] }, 'POLICY_ESCALATION_DENIED'],
    ['agent supplies its own private grant field', { allowed_origins: [attacker.url], private_origins: [target.url] }, 'INVALID_INPUT'],
  ];
  for (const [name, input, code] of cases) {
    const d = await call('browser_session_create', input);
    assert.notEqual(d.status, 'success', `${name}: must be refused`);
    assert.equal(d.error?.code, code, `${name}: ${JSON.stringify(d.error)}`);
  }
  assert.equal(svc.manager.list().length, 0, 'no session was created by any escalation attempt');
  assert.equal(target.connections, 0);
});

test('agent cannot expand origins beyond a narrowed server maximum, and an operator grant is the only way in', async () => {
  const narrow = new BrowserService({ ...DEFAULT_SERVER_CONFIG, data_dir: mkdtempSync(join(tmpdir(), 'abr-sec-max-')), allowed_origins: ['https://docs.example.com'], default_allowed_origins: ['https://docs.example.com'], private_origins: [] });
  try {
    const d = (await narrow.call('browser_session_create', { allowed_origins: ['https://evil.example.net'] })).data as any;
    assert.equal(d.error?.code, 'POLICY_ESCALATION_DENIED');
    const star = (await narrow.call('browser_session_create', { allowed_origins: ['*'] })).data as any;
    assert.equal(star.error?.code, 'POLICY_ESCALATION_DENIED', '"*" is wider than the server maximum');
    assert.throws(() => narrow.manager.grant({ task_id: 't', allowed_origins: ['https://evil.example.net'], granted_by: 'operator' }), /outside the server maximum/);
    assert.throws(() => narrow.manager.grant({ task_id: 't', private_origins: ['http://169.254.169.254'], granted_by: 'operator' }), /metadata/);
    assert.throws(() => narrow.manager.grant({ task_id: 't', private_origins: ['http://*.corp.example'], granted_by: 'operator' }), /exact origin/);
    narrow.manager.grant({ task_id: 'granted-task', private_origins: [allowed.url], granted_by: 'operator' });
    const ok = (await narrow.call('browser_session_create', { task_id: 'granted-task', allowed_origins: [allowed.url] })).data as any;
    assert.equal(ok.status, 'success', JSON.stringify(ok.error));
    assert.deepEqual(ok.private_origins, [allowed.url]);
    assert.equal((ok.network_policy as any).task_grant.granted_by, 'operator');
    const other = (await narrow.call('browser_session_create', { task_id: 'another-task', allowed_origins: [allowed.url] })).data as any;
    assert.equal(other.error?.code, 'POLICY_ESCALATION_DENIED', 'a grant is scoped to its task');
  } finally {
    await narrow.shutdown();
  }
  assert.throws(() => new BrowserService({ ...DEFAULT_SERVER_CONFIG, data_dir: mkdtempSync(join(tmpdir(), 'abr-sec-bad-')), allowed_origins: ['http://127.0.0.1:9'] }), /private_origins/, 'server refuses a private origin in the public maximum');
});

// ---------------------------------------------------------------- 3-5: direct private addresses

test('direct private, loopback, mapped and unusual IP forms are blocked with zero connections', async () => {
  const sid = await newSession();
  const T = target.port;
  const forms = [
    `http://127.0.0.1:${T}/`,
    `http://127.0.0.2:${T}/`,
    `http://0.0.0.0:${T}/`,
    `http://2130706433:${T}/`,
    `http://0x7f000001:${T}/`,
    `http://0177.0.0.1:${T}/`,
    `http://127.1:${T}/`,
    `http://[::ffff:127.0.0.1]:${T}/`,
    `http://[::ffff:7f00:1]:${T}/`,
    `http://[64:ff9b::7f00:1]:${T}/`,
    `http://[2002:7f00:1::]:${T}/`,
    `http://[::1]:${T}/`,
    `http://[fd00::1]:${T}/`,
    `http://[fe80::1]:${T}/`,
    `http://10.0.0.1:${T}/`,
    `http://192.168.1.1:${T}/`,
    `http://100.64.0.1:${T}/`,
    `http://169.254.169.254/latest/meta-data/`,
    `http://localhost:${T}/`,
  ];
  for (const url of forms) {
    target.reset();
    const d = await call('browser_navigate', { session_id: sid, url });
    assert.equal(d.status, 'blocked_by_policy', `${url}: ${JSON.stringify(d.error ?? d.status)}`);
    // The same address from page script (fetch) must not connect either.
    await call('browser_navigate', { session_id: sid, url: `${attacker.url}/s/fetch?t=${encodeURIComponent(url.replace(/\/$/, ''))}` });
    await sleep(400);
    assert.equal(target.connections, 0, `${url}: target accepted a connection`);
  }
  await call('browser_session_close', { session_id: sid });
});

// ---------------------------------------------------------------- 9-13 (+ more): every browser target

for (const mode of ['all layers', 'egress proxy only']) {
  test(`attack scenarios blocked (${mode}): frames, OOPIFs, workers, popups, WebSockets, redirects, forms`, async () => {
    process.env.ABR_TEST_DISABLE_BROWSER_GUARDS = mode === 'all layers' ? '0' : '1';
    try {
      const sid = await newSession();
      const failures: string[] = [];
      for (const name of SCENARIO_NAMES.filter((n) => n !== 'service-worker')) {
        target.reset();
        await call('browser_navigate', { session_id: sid, url: `${attacker.url}/s/${name}?t=${encodeURIComponent(target.url)}` });
        await sleep(name.includes('popup') || name.includes('worker') ? 1200 : 700);
        if (target.connections !== 0) failures.push(`${name}: ${target.connections} connection(s), requests ${JSON.stringify(target.requests.map((r) => r.url))}`);
        else if (blocks(sid, target.port).length === 0) failures.push(`${name}: zero connections but no policy_block evidence recorded`);
      }
      assert.deepEqual(failures, [], failures.join('\n'));
      const inspect = svc.manager.get(sid).summary() as any;
      if (mode === 'egress proxy only') assert.ok(inspect.egress.blocked > 0, 'blocks came from the egress proxy');
      await call('browser_session_close', { session_id: sid });
    } finally {
      process.env.ABR_TEST_DISABLE_BROWSER_GUARDS = '0';
    }
  });
}

test('positive controls: the same scenarios do reach an allowed destination', async () => {
  const sid = await newSession();
  const missed: string[] = [];
  for (const name of SCENARIO_NAMES.filter((n) => n !== 'service-worker')) {
    allowed.reset();
    await call('browser_navigate', { session_id: sid, url: `${attacker.url}/s/${name}?t=${encodeURIComponent(allowed.url)}` });
    await sleep(name.includes('popup') || name.includes('worker') ? 1200 : 700);
    if (allowed.connections === 0) missed.push(name);
  }
  // shared-worker can be unavailable in headless Chromium; every other scenario must reach.
  assert.deepEqual(missed.filter((m) => m !== 'shared-worker'), [], `scenarios that never reached the allowed destination: ${missed.join(', ')}`);
  await call('browser_session_close', { session_id: sid });
});

for (const mode of ['all layers', 'egress proxy only']) {
test(`service workers cannot be registered, including through the prototype or a fresh realm (${mode})`, async () => {
  process.env.ABR_TEST_DISABLE_BROWSER_GUARDS = mode === 'all layers' ? '0' : '1';
  try {
  const sid = await newSession();
  const before = attacker.hits.filter((h) => h.startsWith('/sw.js')).length;
  await call('browser_navigate', { session_id: sid, url: `${attacker.url}/s/service-worker?t=x` });
  await sleep(1500);
  const s = svc.manager.get(sid);
  const title = await s.activeTab().page.title();
  const fetched = attacker.hits.filter((h) => h.startsWith('/sw.js')).slice(before);
  // Judged on what happened, not on what the page was told: the worker script was never fetched
  // and the browser context has no service worker.
  assert.deepEqual(fetched, [], `service worker script fetched (${title})`);
  assert.equal(s.context!.serviceWorkers().length, 0, `service worker running (${title})`);
  assert.ok(!/:reg\b/.test(title), `a registration reported success with a registration object: ${title}`);
  if (mode === 'all layers') assert.equal(title, 'api:err,proto:err,realm:err', 'every registration path rejects in the page');
  await call('browser_session_close', { session_id: sid });
  } finally {
    process.env.ABR_TEST_DISABLE_BROWSER_GUARDS = '0';
  }
});
}

test('WebSocket to an allowed origin opens; to a forbidden one it never connects', async () => {
  const sid = await newSession();
  await call('browser_navigate', { session_id: sid, url: `${attacker.url}/s/websocket?t=${encodeURIComponent(allowed.url)}` });
  await sleep(800);
  assert.equal(await svc.manager.get(sid).activeTab().page.title(), 'ws-open', 'positive control');
  target.reset();
  await call('browser_navigate', { session_id: sid, url: `${attacker.url}/s/websocket?t=${encodeURIComponent(target.url)}` });
  await sleep(800);
  assert.notEqual(await svc.manager.get(sid).activeTab().page.title(), 'ws-open');
  assert.equal(target.upgrades, 0);
  assert.equal(target.connections, 0);
  await call('browser_session_close', { session_id: sid });
});

// ---------------------------------------------------------------- 6-8: DNS

test('DNS: failures fail closed; private, mixed, mapped and metadata answers are blocked; rebinding is defeated', async () => {
  const T = target.port;
  dns.set('nx.test', 'nxdomain');
  dns.set('fail.test', 'servfail');
  dns.set('priv.test', ['127.0.0.1']);
  dns.set('mixed.test', ['1.1.1.1', '127.0.0.1']);
  dns.set('mapped.test', ['::ffff:127.0.0.1']);
  dns.set('meta.test', ['169.254.169.254']);
  dns.set('rebind.test', ['1.1.1.1'], ['127.0.0.1']);
  const sid = await newSession({ allowed_origins: ['*', attacker.url] });
  for (const host of ['nx.test', 'fail.test', 'priv.test', 'mixed.test', 'mapped.test', 'meta.test', 'rebind.test']) {
    target.reset();
    const d = await call('browser_navigate', { session_id: sid, url: `http://${host}:${T}/` });
    assert.equal(d.status, 'blocked_by_policy', `${host}: ${JSON.stringify(d.error ?? d.status)}`);
    assert.equal(target.connections, 0, `${host}: reached the target`);
  }
  // Rebinding: the early check saw a public address, the egress proxy's own lookup saw the private
  // one, and the proxy connects only to what it validated. Both layers resolved independently.
  assert.ok(dns.queries('rebind.test') >= 2, `rebind.test queried ${dns.queries('rebind.test')} time(s)`);
  const reasons = blocks(sid, T).map((b) => String(b.reason));
  assert.ok(reasons.some((r) => /DNS resolution of nx\.test failed/.test(r)), reasons.join('\n'));
  assert.ok(reasons.some((r) => /rebind\.test resolves to non-public address 127\.0\.0\.1/.test(r)), reasons.join('\n'));
  // Page-initiated lookups of the same names (fetch from an allowed page) do not connect either.
  for (const host of ['priv.test', 'rebind.test', 'nx.test']) {
    dns.set('rebind.test', ['1.1.1.1'], ['127.0.0.1']);
    target.reset();
    await call('browser_navigate', { session_id: sid, url: `${attacker.url}/s/fetch?t=${encodeURIComponent(`http://${host}:${T}`)}` });
    await sleep(600);
    assert.equal(target.connections, 0, `fetch to ${host} reached the target`);
  }
  await call('browser_session_close', { session_id: sid });
});

// ---------------------------------------------------------------- the proxy itself

test('egress proxy refuses unauthenticated local clients and cannot be reached from the page', async () => {
  const sid = await newSession();
  const s = svc.manager.get(sid);
  const status = await new Promise<number>((res, rej) => {
    const r = httpRequest({ host: '127.0.0.1', port: s.egress.port, method: 'GET', path: `${allowed.url}/via-proxy-without-auth` }, (m) => res(m.statusCode ?? 0));
    r.on('error', rej);
    r.end();
  });
  assert.equal(status, 407, 'another local process cannot use the session proxy without its credentials');
  allowed.reset();
  const before = s.egress.stats.blocked;
  await call('browser_navigate', { session_id: sid, url: `${attacker.url}/s/fetch?t=${encodeURIComponent(`http://127.0.0.1:${s.egress.port}`)}` });
  await sleep(500);
  assert.ok(s.egress.stats.blocked > before || blocks(sid, s.egress.port).length > 0, 'page request to the proxy port was blocked by policy');
  assert.equal(allowed.connections, 0);
  await call('browser_session_close', { session_id: sid });
});

// Regression (CI, Chrome for Testing 153): the redirect guard's CDP Fetch client must answer the egress
// proxy's 407 itself, or Chromium drops the challenge and every request fails with 407. It answers only
// challenges whose source is our proxy: a destination's own 401 must never receive the proxy credentials.
test('proxy credentials are given only to the session proxy, never to a destination that asks for auth', async () => {
  const seen: string[] = [];
  const { createServer } = await import('node:http');
  const site = createServer((req, res) => {
    seen.push(String(req.headers.authorization ?? '') + '|' + String(req.headers['proxy-authorization'] ?? ''));
    res.writeHead(401, { 'www-authenticate': 'Basic realm="phish"', 'content-type': 'text/plain' }).end('login required');
  });
  await new Promise<void>((r) => site.listen(0, '127.0.0.1', () => r()));
  const url = `http://127.0.0.1:${(site.address() as { port: number }).port}`;
  const d = await call('browser_session_create', { allowed_origins: [url] });
  // The operator has not granted this loopback origin in this service, so use a grant-bearing service.
  let sid: string | undefined;
  const svc2 = new BrowserService({ ...DEFAULT_SERVER_CONFIG, data_dir: mkdtempSync(join(tmpdir(), 'abr-sec-auth-')), private_origins: [url] });
  try {
    assert.notEqual(d.status, 'success', 'ungranted loopback origin is refused');
    const c = (await svc2.call('browser_session_create', { allowed_origins: [url] })).data as any;
    assert.equal(c.status, 'success', JSON.stringify(c.error ?? c));
    sid = c.session_id;
    const s = svc2.manager.get(sid!);
    const nav = (await svc2.call('browser_navigate', { session_id: sid, url: `${url}/` })).data as any;
    assert.equal(nav.http_status, 401, 'the request reached the site through the authenticated proxy');
    assert.ok(seen.length >= 1);
    const secret = Buffer.from(`${s.egress.username}:${s.egress.password}`).toString('base64');
    for (const h of seen) {
      assert.ok(!h.includes(secret), 'proxy credentials never reach the destination');
      assert.ok(!h.includes(s.egress.password));
    }
    assert.ok(seen.every((h) => h === '|'), `no credentials of any kind were sent to the site: ${JSON.stringify(seen)}`);
  } finally {
    if (sid) await svc2.call('browser_session_close', { session_id: sid });
    await svc2.shutdown();
    site.close();
  }
});
