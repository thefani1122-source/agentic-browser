import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { request as httpsRequest } from 'node:https';
import type { Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { assertTransportSafe, createHttpServer, listen, type HttpOptions, type Tokens } from '../../src/interfaces/http.js';
import { BrowserService } from '../../src/service/service.js';
import { DEFAULT_SERVER_CONFIG } from '../../src/session/manager.js';

/**
 * Transport security (docs/deployment.md, "Transport"): plain HTTP only on loopback, TLS or a
 * trusted TLS proxy otherwise; no long-lived tokens in URLs; short-lived session-bound tickets;
 * per-principal session ownership; security headers; rate limits; no internals in errors; no
 * tokens in logs.
 */

const tokens: Tokens = {
  agent: 'agent-token-transport-0123456789abcdef',
  operator: 'operator-token-transport-0123456789abc',
  agents: { ci: 'ci-agent-token-transport-0123456789ab', bot: 'bot-agent-token-transport-012345678' },
};
const ALL_TOKENS = [tokens.agent, tokens.operator, tokens.agents!.ci, tokens.agents!.bot];

let svc: BrowserService;
const servers: Server[] = [];
const logged: string[] = [];
const origWrite = process.stderr.write.bind(process.stderr);

before(() => {
  // Capture everything the server logs during the suite (the last test checks it for tokens).
  process.stderr.write = ((chunk: string | Uint8Array, ...rest: unknown[]) => {
    logged.push(String(chunk));
    return (origWrite as (...a: unknown[]) => boolean)(chunk, ...rest);
  }) as typeof process.stderr.write;
  svc = new BrowserService({ ...DEFAULT_SERVER_CONFIG, data_dir: mkdtempSync(join(tmpdir(), 'abr-sec-tr-')), max_level: 'test_mutation' });
});

after(async () => {
  process.stderr.write = origWrite;
  for (const s of servers) s.close();
  await svc.shutdown();
});

async function serve(opts: HttpOptions = {}, host = '127.0.0.1'): Promise<string> {
  const server = createHttpServer(svc, tokens, opts);
  servers.push(server);
  const port = await listen(server, 0, host);
  return `${opts.tls ? 'https' : 'http'}://127.0.0.1:${port}`;
}
const auth = (t: string, extra: Record<string, string> = {}) => ({ authorization: `Bearer ${t}`, 'content-type': 'application/json', ...extra });
async function tool(base: string, t: string, name: string, input: Record<string, unknown>) {
  const r = await fetch(`${base}/v1/tools/${name}`, { method: 'POST', headers: auth(t), body: JSON.stringify(input) });
  return (await r.json()).data;
}

test('plain HTTP is refused on non-loopback interfaces, by the library and by the CLI', () => {
  assert.doesNotThrow(() => assertTransportSafe('127.0.0.1', {}));
  assert.doesNotThrow(() => assertTransportSafe('::1', {}));
  assert.doesNotThrow(() => assertTransportSafe('localhost', {}));
  for (const h of ['0.0.0.0', '::', '10.0.0.5', '192.168.1.2', 'abr.example.com']) assert.throws(() => assertTransportSafe(h, {}), /refusing to serve plain HTTP/, h);
  assert.doesNotThrow(() => assertTransportSafe('0.0.0.0', { behindTlsProxy: true }));
  assert.doesNotThrow(() => assertTransportSafe('0.0.0.0', { tls: { cert: 'x', key: 'y' } }));
  const cli = spawnSync(process.execPath, ['--import', 'tsx', 'src/interfaces/cli.ts', 'serve', '--host', '0.0.0.0', '--port', '0', '--data-dir', mkdtempSync(join(tmpdir(), 'abr-cli-'))], { encoding: 'utf8', timeout: 60_000 });
  assert.notEqual(cli.status, 0);
  assert.match(cli.stderr, /refusing to serve plain HTTP on 0\.0\.0\.0/);
});

test('HTTPS: serves with TLS and HSTS; plain HTTP to the TLS port gets nothing usable', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'abr-tls-'));
  const gen = spawnSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1', '-keyout', join(dir, 'key.pem'), '-out', join(dir, 'cert.pem')], { encoding: 'utf8' });
  assert.equal(gen.status, 0, gen.stderr);
  const cert = readFileSync(join(dir, 'cert.pem'));
  const base = await serve({ tls: { cert, key: readFileSync(join(dir, 'key.pem')) } });
  const res = await new Promise<{ status: number; headers: Record<string, unknown>; body: string }>((resolve, reject) => {
    const r = httpsRequest(`${base}/v1/sessions`, { ca: cert, headers: auth(tokens.operator) }, (m) => {
      let b = '';
      m.on('data', (d) => (b += d));
      m.on('end', () => resolve({ status: m.statusCode ?? 0, headers: m.headers, body: b }));
    });
    r.on('error', reject);
    r.end();
  });
  assert.equal(res.status, 200, res.body);
  assert.match(String(res.headers['strict-transport-security']), /max-age=/);
  const plain = await fetch(base.replace('https', 'http') + '/v1/sessions', { headers: auth(tokens.operator) }).then((r) => r.status, () => 'connection failed');
  assert.notEqual(plain, 200, 'the TLS port does not answer plain HTTP');
});

test('behind a TLS proxy: requests that did not come through it (no X-Forwarded-Proto: https) are refused', async () => {
  const base = await serve({ behindTlsProxy: true });
  assert.equal((await fetch(`${base}/v1/sessions`, { headers: auth(tokens.operator) })).status, 421);
  assert.equal((await fetch(`${base}/v1/sessions`, { headers: auth(tokens.operator, { 'x-forwarded-proto': 'http' }) })).status, 421);
  assert.equal((await fetch(`${base}/v1/sessions`, { headers: auth(tokens.operator, { 'x-forwarded-proto': 'https' }) })).status, 200);
});

test('security headers on API responses; errors never carry internals', async () => {
  const base = await serve();
  const r = await fetch(`${base}/v1/sessions`, { headers: auth(tokens.operator) });
  for (const h of ['x-content-type-options', 'x-frame-options', 'referrer-policy', 'cache-control', 'cross-origin-resource-policy']) assert.ok(r.headers.get(h), `missing ${h}`);
  assert.equal(r.headers.get('cache-control'), 'no-store');
  const orig = svc.manager.approvals.list.bind(svc.manager.approvals);
  svc.manager.approvals.list = () => {
    throw new Error('ENOENT: secret internal path /srv/abr/keys/master.key');
  };
  try {
    const e = await fetch(`${base}/v1/approvals`, { headers: auth(tokens.operator) });
    assert.equal(e.status, 500);
    const j = await e.json();
    assert.equal(j.error, 'internal error');
    assert.match(j.error_id, /^[0-9a-f-]{36}$/);
    assert.ok(!JSON.stringify(j).includes('/srv/abr'), 'no internal detail in the response');
  } finally {
    svc.manager.approvals.list = orig;
  }
  const bad = await fetch(`${base}/v1/tools/browser_session_list`, { method: 'POST', headers: auth(tokens.agent), body: '{not json' });
  assert.equal(bad.status, 400);
});

test('tokens are never accepted in URLs; tickets are short-lived and bound to session, endpoint and principal', async () => {
  const base = await serve({ ticketTtlMs: 1500 });
  const a = (await tool(base, tokens.agents!.ci, 'browser_session_create', {})).session_id;
  const b = (await tool(base, tokens.agents!.ci, 'browser_session_create', {})).session_id;
  try {
    assert.equal((await fetch(`${base}/v1/sessions/${a}/stream?token=${tokens.agents!.ci}`)).status, 400);
    const tk = await (await fetch(`${base}/v1/sessions/${a}/tickets`, { method: 'POST', headers: auth(tokens.agents!.ci), body: JSON.stringify({ kind: 'stream' }) })).json();
    assert.ok(tk.ticket && !ALL_TOKENS.some((t) => tk.url.includes(t)), 'ticket URL holds no long-lived token');
    // Works for its own session and endpoint…
    const ac = new AbortController();
    const s = await fetch(`${base}${tk.url}`, { signal: ac.signal });
    assert.equal(s.status, 200);
    const first = await s.body!.getReader().read();
    assert.match(Buffer.from(first.value!).toString(), /data: /, 'events stream');
    ac.abort();
    // …not for another session, not for the live endpoint, not as a bearer token.
    assert.equal((await fetch(`${base}/v1/sessions/${b}/stream?ticket=${tk.ticket}`)).status, 401);
    assert.equal((await fetch(`${base}/v1/sessions/${a}/live.png?ticket=${tk.ticket}`)).status, 401);
    assert.equal((await fetch(`${base}/v1/sessions`, { headers: { authorization: `Bearer ${tk.ticket}` } })).status, 401);
    // Live view tickets: operator only.
    assert.equal((await fetch(`${base}/v1/sessions/${a}/tickets`, { method: 'POST', headers: auth(tokens.agents!.ci), body: JSON.stringify({ kind: 'live' }) })).status, 403);
    // Expiry.
    await new Promise((r) => setTimeout(r, 1700));
    assert.equal((await fetch(`${base}${tk.url}`)).status, 401, 'expired ticket');
  } finally {
    await tool(base, tokens.operator, 'browser_session_close', { session_id: a });
    await tool(base, tokens.operator, 'browser_session_close', { session_id: b });
  }
});

test('session ownership: another agent principal cannot see, use or stream a session; the operator can', async () => {
  const base = await serve();
  const sid = (await tool(base, tokens.agents!.ci, 'browser_session_create', {})).session_id;
  try {
    const listBot = await (await fetch(`${base}/v1/sessions`, { headers: auth(tokens.agents!.bot) })).json();
    assert.ok(!listBot.sessions.some((s: { session_id: string }) => s.session_id === sid), 'not listed for bot');
    const useBot = await tool(base, tokens.agents!.bot, 'browser_observe', { session_id: sid });
    assert.equal(useBot.error?.code, 'SESSION_NOT_FOUND', 'indistinguishable from a missing session');
    const closeBot = await tool(base, tokens.agents!.bot, 'browser_session_close', { session_id: sid });
    assert.equal(closeBot.error?.code, 'SESSION_NOT_FOUND');
    assert.equal((await fetch(`${base}/v1/sessions/${sid}/tickets`, { method: 'POST', headers: auth(tokens.agents!.bot), body: JSON.stringify({ kind: 'stream' }) })).status, 404);
    const listCi = await (await fetch(`${base}/v1/sessions`, { headers: auth(tokens.agents!.ci) })).json();
    assert.ok(listCi.sessions.some((s: { session_id: string }) => s.session_id === sid));
    const listOp = await (await fetch(`${base}/v1/sessions`, { headers: auth(tokens.operator) })).json();
    assert.ok(listOp.sessions.some((s: { session_id: string }) => s.session_id === sid));
    assert.equal((await tool(base, tokens.agents!.ci, 'browser_observe', { session_id: sid })).status, 'success');
  } finally {
    await tool(base, tokens.operator, 'browser_session_close', { session_id: sid });
  }
});

test('rate limits: failed authentications per client, then 429', async () => {
  const base = await serve({ authFailuresPerMinute: 5 });
  const codes: number[] = [];
  for (let i = 0; i < 8; i++) codes.push((await fetch(`${base}/v1/sessions`, { headers: auth(`wrong-token-${i}-xxxxxxxxxxxxxxxx`) })).status);
  assert.deepEqual(codes.slice(0, 5), [401, 401, 401, 401, 401]);
  assert.ok(codes.slice(5).every((c) => c === 429), codes.join(','));
  const perPrincipal = await serve({ requestsPerMinute: 3 });
  const r: number[] = [];
  for (let i = 0; i < 5; i++) r.push((await fetch(`${perPrincipal}/v1/sessions`, { headers: auth(tokens.agent) })).status);
  assert.deepEqual(r, [200, 200, 200, 429, 429]);
});

test('no token ever appears in server logs during this suite', () => {
  const all = logged.join('');
  for (const t of ALL_TOKENS) assert.ok(!all.includes(t), 'a token was logged');
});
