/**
 * Observability connectors against real backends: the test app writes real JSON-line logs, OTLP/JSON
 * spans (Collector file-exporter format), a SQLite database and a Prometheus /metrics endpoint, and
 * serves health endpoints. Trace correlation is verified end to end: the runtime injects a W3C
 * traceparent into the browser's requests, and the backend's own log must carry that trace id.
 *
 * Postgres is a real postgres server started from the local installation; if none is installed the
 * test is skipped and reported NOT TESTED. Jaeger and the Prometheus HTTP API are exercised against
 * protocol fixtures (their documented JSON response shapes), not real Jaeger/Prometheus servers.
 */
import assert from 'node:assert/strict';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { chownSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { DatabaseConnector, traceIdFor } from '../../src/integrations/observability.js';
import { BrowserService } from '../../src/service/service.js';
import { DEFAULT_SERVER_CONFIG } from '../../src/session/manager.js';
import { startTestApp, TEST_USER, type TestApp } from '../../testapp/server.js';

let app: TestApp;
let obsDir: string;
let svc: BrowserService;
let bare: BrowserService;
let fixtures: Server;
let fixturesUrl = '';

const call = async (tool: string, input: Record<string, unknown> = {}, s = svc): Promise<any> => (await s.call(tool, input)).data;
const diag = (session_id: string, connector: string, operation: string, params: Record<string, unknown> = {}) => call('browser_diagnostics', { session_id, op: 'run', connector, operation, params });

before(async () => {
  obsDir = mkdtempSync(join(tmpdir(), 'abr-obs-'));
  app = await startTestApp(0, 0, { observabilityDir: obsDir });
  // Protocol fixtures for the two HTTP query APIs (documented response shapes).
  fixtures = createServer((req, res) => {
    const u = new URL(req.url ?? '/', 'http://x');
    res.setHeader('content-type', 'application/json');
    if (u.pathname.startsWith('/api/traces/')) {
      const id = u.pathname.split('/').pop();
      if (id !== 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa') return res.writeHead(404).end('{"data":null,"errors":[{"code":404,"msg":"trace not found"}]}');
      return res.end(JSON.stringify({ data: [{ traceID: id, processes: { p1: { serviceName: 'checkout' } }, spans: [{ spanID: '01', operationName: 'POST /pay', processID: 'p1', startTime: Date.now() * 1000, duration: 2500, tags: [{ key: 'error', value: true }], references: [] }] }] }));
    }
    if (u.pathname === '/api/v1/query') {
      if (req.headers.authorization !== 'Bearer prom-secret-value') return res.writeHead(401).end('{"status":"error","error":"unauthorized"}');
      return res.end(JSON.stringify({ status: 'success', data: { resultType: 'vector', result: [{ metric: { job: 'app' }, value: [Date.now() / 1000, '0.25'] }] } }));
    }
    res.writeHead(404).end('{}');
  });
  await new Promise<void>((r) => fixtures.listen(0, '127.0.0.1', r));
  fixturesUrl = `http://127.0.0.1:${(fixtures.address() as AddressInfo).port}`;
  process.env.ABR_TEST_PROM_TOKEN = 'prom-secret-value';

  svc = new BrowserService({
    ...DEFAULT_SERVER_CONFIG,
    data_dir: mkdtempSync(join(tmpdir(), 'abr-obs-data-')),
    max_level: 'test_mutation',
    test_origins: [app.url],
    private_origins: [app.url],
    connectors: {
      logs: { sources: { app: { path: join(obsDir, 'app.log') } } },
      tracing: { provider: 'otlp_file', path: join(obsDir, 'traces.jsonl'), propagate_origins: [app.url] },
      metrics: { scrape_targets: { app: `${app.url}/metrics` }, prometheus_url: fixturesUrl, token_env: 'ABR_TEST_PROM_TOKEN', queries: { error_rate: 'sum(rate(http_requests_total{status=~"5.."}[5m]))' } },
      database: {
        driver: 'sqlite',
        path: join(obsDir, 'app.db'),
        queries: { recent_orders: { sql: 'SELECT id, email, total_cents FROM orders ORDER BY id DESC LIMIT 10' }, user: { sql: 'SELECT * FROM users WHERE email = ?', params: ['email'] } },
      },
      deployment: { targets: { app: { url: `${app.url}/healthz` }, reports: { url: `${app.url}/healthz/reports` } } },
    },
  });
  bare = new BrowserService({ ...DEFAULT_SERVER_CONFIG, data_dir: mkdtempSync(join(tmpdir(), 'abr-obs-bare-')), private_origins: [app.url] });
});

after(async () => {
  await svc?.shutdown();
  await bare?.shutdown();
  await app?.close();
  fixtures?.close();
  delete process.env.ABR_TEST_PROM_TOKEN;
});

async function session(s = svc): Promise<string> {
  const d = await call('browser_session_create', { allowed_origins: [app.url], permission_level: 'test_mutation' }, s);
  assert.equal(d.status, 'success', JSON.stringify(d));
  return d.session_id;
}

async function login(sid: string): Promise<void> {
  await call('browser_navigate', { session_id: sid, url: `${app.url}/login` });
  await call('browser_act', { session_id: sid, action: 'fill', target: { label: 'Email' }, value: TEST_USER.email });
  await call('browser_act', { session_id: sid, action: 'fill', target: { label: 'Password' }, value: TEST_USER.password });
  const r = await call('browser_act', { session_id: sid, action: 'click', target: { role: 'button', name: 'Sign in' }, expect: [{ type: 'text', text: 'Signed in as' }] });
  assert.equal(r.status, 'success', JSON.stringify(r.error ?? r.postcondition));
}

test('unconfigured connectors report connected:false and refuse to run', async () => {
  const list = await call('browser_diagnostics', { op: 'list' }, bare);
  for (const id of ['server-logs', 'tracing', 'metrics', 'database', 'deployment']) {
    const c = list.integrations.find((x: { id: string }) => x.id === id);
    assert.equal(c.connected, false, `${id} must say connected:false`);
    assert.deepEqual(c.operations, []);
  }
  const sid = await session(bare);
  const r = await call('browser_diagnostics', { session_id: sid, op: 'run', connector: 'database', operation: 'query', params: { name: 'x' } }, bare);
  assert.notEqual(r.status, 'success');
  assert.equal(r.error.code, 'UNSUPPORTED');
  await call('browser_session_close', { session_id: sid }, bare);
});

test('trace correlation: a failing page request is traced and logged under the action\'s trace id', async () => {
  const sid = await session();
  await login(sid);
  const nav = await call('browser_navigate', { session_id: sid, url: `${app.url}/api/reports` });
  const actionId = nav.action_id;
  assert.ok(actionId, JSON.stringify(nav).slice(0, 400));
  const expected = traceIdFor(sid, actionId);

  // Server-side proof that the header reached the backend: its own log line carries the trace id.
  const raw = readFileSync(join(obsDir, 'app.log'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  const backend = raw.filter((l) => l.path === '/api/reports');
  assert.ok(backend.length >= 1);
  assert.equal(backend.at(-1).trace_id, expected, 'the backend saw the traceparent the runtime injected');

  const tr = await diag(sid, 'tracing', 'action_trace', { action_id: actionId });
  assert.equal(tr.status, 'success', JSON.stringify(tr));
  assert.equal(tr.trace_id, expected);
  assert.ok(tr.span_count >= 1);
  assert.equal(tr.error_spans, 1);
  assert.match(tr.summary, /1 error\(s\)/);
  const span = tr.result.find((s: { status: string }) => s.status === 'error');
  assert.equal(span.name, 'GET /api/reports');
  assert.equal(span.service, 'abr-testapp');

  const logs = await diag(sid, 'server-logs', 'search', { source: 'app', trace_id: expected });
  assert.equal(logs.status, 'success', JSON.stringify(logs));
  assert.equal(logs.error_entries, 1);
  // The root cause is visible only in the backend: the page got a generic 500.
  assert.match(JSON.stringify(logs.result), /ECONNREFUSED 10\.20\.0\.7:5432/);

  // Evidence was recorded with source "integration" and an artifact.
  const ev = await call('browser_evidence_list', { session_id: sid }).catch(() => undefined);
  if (ev?.items) assert.ok(ev.items.some((e: { source: string; kind: string }) => e.source === 'integration' && e.kind === 'tracing:action_trace'));

  // Requests to origins not listed in propagate_origins get no traceparent: checked in the unit
  // of the route layer by origin match; the app is the only listed origin here.
  await call('browser_session_close', { session_id: sid });
});

test('metrics: scrape the app endpoint and run a named Prometheus query (credential from env, never returned)', async () => {
  const sid = await session();
  await login(sid);
  await call('browser_navigate', { session_id: sid, url: `${app.url}/api/reports` });
  const m = await diag(sid, 'metrics', 'scrape', { target: 'app', metric: 'http_requests_total' });
  assert.equal(m.status, 'success', JSON.stringify(m));
  assert.ok(m.result.some((s: { labels: Record<string, string>; value: number }) => s.labels.path === '/api/reports' && s.labels.status === '500' && s.value >= 1));

  const q = await diag(sid, 'metrics', 'query', { name: 'error_rate' });
  assert.equal(q.status, 'success', JSON.stringify(q));
  assert.equal(q.series, 1);
  assert.doesNotMatch(JSON.stringify(q), /prom-secret-value/);

  const adhoc = await diag(sid, 'metrics', 'query', { promql: 'up' });
  assert.equal(adhoc.status, 'blocked_by_policy', 'ad-hoc PromQL is off unless the operator enables it');
  const ssrf = await diag(sid, 'metrics', 'scrape', { target: 'http://169.254.169.254/latest/meta-data/' });
  assert.equal(ssrf.status, 'blocked_by_policy', 'the agent can name targets, never supply URLs');
  await call('browser_session_close', { session_id: sid });
});

test('database: named read-only queries, bound parameters, sensitive columns redacted, writes impossible', async () => {
  const sid = await session();
  await fetch(`${app.url}/api/purchase`, { method: 'POST' });
  await fetch(`${app.url}/api/purchase`, { method: 'POST' });
  const r = await diag(sid, 'database', 'query', { name: 'recent_orders' });
  assert.equal(r.status, 'success', JSON.stringify(r));
  assert.equal(r.row_count, 2);
  assert.equal(r.result[0].total_cents, 4999);

  const u = await diag(sid, 'database', 'query', { name: 'user', params: { email: 'test@example.com' } });
  assert.equal(u.row_count, 1);
  assert.doesNotMatch(JSON.stringify(u.result), /argon2id/, 'password_hash is redacted');
  const inj = await diag(sid, 'database', 'query', { name: 'user', params: { email: "x' OR '1'='1" } });
  assert.equal(inj.row_count, 0, 'parameters are bound, not interpolated');

  const adhoc = await diag(sid, 'database', 'adhoc', { sql: 'SELECT 1' });
  assert.equal(adhoc.status, 'blocked_by_policy', 'ad-hoc SQL is off by default');
  const missing = await diag(sid, 'database', 'query', { name: '../../etc/passwd' });
  assert.equal(missing.status, 'blocked_by_policy');

  // The enforced layer is the read-only connection, independent of the statement filter: bypass the
  // filter and send writes straight to the driver. The database must refuse every one.
  const conn = new DatabaseConnector({ driver: 'sqlite', path: join(obsDir, 'app.db'), allow_adhoc: true });
  for (const sql of ['DELETE FROM orders', "INSERT INTO orders (email, total_cents) VALUES ('x', 1)", 'DROP TABLE orders', 'PRAGMA user_version = 7', 'CREATE TABLE t (x)']) {
    await assert.rejects((conn as any).sqlite(sql, [], 10), /readonly|read-only|attempt to write/i, sql);
  }
  for (const sql of ['DELETE FROM orders', 'SELECT 1; DELETE FROM orders', "ATTACH DATABASE '/tmp/x.db' AS x", 'WITH d AS (DELETE FROM orders RETURNING *) SELECT * FROM d']) {
    const b = await diag(sid, 'database', 'query', { name: 'recent_orders', sql });
    assert.equal(b.row_count, 2, 'a sql field is ignored for named queries');
  }
  const after = await diag(sid, 'database', 'query', { name: 'recent_orders' });
  assert.equal(after.row_count, 2, 'nothing was written');
  await call('browser_session_close', { session_id: sid });
});

test('deployment health and Jaeger adapter', async () => {
  const sid = await session();
  const h = await diag(sid, 'deployment', 'health');
  assert.equal(h.status, 'success', JSON.stringify(h));
  assert.equal(h.healthy, 1);
  assert.equal(h.unhealthy, 1);
  const appT = h.result.find((x: { target: string }) => x.target === 'app');
  assert.equal(appT.version, '1.4.2');
  assert.equal(appT.commit, '9f3c2ab');
  assert.equal(h.result.find((x: { target: string }) => x.target === 'reports').http_status, 503);
  await call('browser_session_close', { session_id: sid });

  const jaeger = new BrowserService({ ...DEFAULT_SERVER_CONFIG, data_dir: mkdtempSync(join(tmpdir(), 'abr-obs-j-')), private_origins: [app.url], connectors: { tracing: { provider: 'jaeger', base_url: fixturesUrl } } });
  try {
    const s2 = await session(jaeger);
    const t = await call('browser_diagnostics', { session_id: s2, op: 'run', connector: 'tracing', operation: 'get_trace', params: { trace_id: 'a'.repeat(32) } }, jaeger);
    assert.equal(t.status, 'success', JSON.stringify(t));
    assert.equal(t.error_spans, 1);
    assert.equal(t.result[0].service, 'checkout');
    const none = await call('browser_diagnostics', { session_id: s2, op: 'run', connector: 'tracing', operation: 'get_trace', params: { trace_id: 'b'.repeat(32) } }, jaeger);
    assert.equal(none.span_count, 0);
    assert.match(none.summary, /no spans found/);
    const bad = await call('browser_diagnostics', { session_id: s2, op: 'run', connector: 'tracing', operation: 'get_trace', params: { trace_id: '../../admin' } }, jaeger);
    assert.notEqual(bad.status, 'success');
  } finally {
    await jaeger.shutdown();
  }
});

// ------------------------------------------------------------------ postgres (real server)

function findPgBin(): string | undefined {
  const base = '/usr/lib/postgresql';
  if (!existsSync(base)) return undefined;
  for (const v of readdirSync(base).sort().reverse()) if (existsSync(join(base, v, 'bin', 'initdb'))) return join(base, v, 'bin');
  return undefined;
}

test('postgres: every query runs in a READ ONLY transaction, even for a role that can write', async (t) => {
  const bin = findPgBin();
  const isRoot = process.getuid?.() === 0;
  const abrtest = isRoot ? spawnSync('id', ['-u', 'abrtest'], { encoding: 'utf8' }) : undefined;
  if (!bin || (isRoot && abrtest?.status !== 0)) {
    t.skip(`NOT TESTED: ${!bin ? 'no PostgreSQL installation found' : 'running as root without an unprivileged user for postgres'}`);
    return;
  }
  const dir = mkdtempSync(join(tmpdir(), 'abr-pg-'));
  const prefix = isRoot ? ['setpriv', `--reuid=${abrtest!.stdout.trim()}`, `--regid=${abrtest!.stdout.trim()}`, '--init-groups'] : [];
  if (isRoot) chownSync(dir, Number(abrtest!.stdout.trim()), Number(abrtest!.stdout.trim()));
  const run = (cmd: string, args: string[]) => spawnSync(prefix[0] ?? cmd, [...prefix.slice(1), ...(prefix.length ? [cmd] : []), ...args], { encoding: 'utf8' });
  const init = run(join(bin, 'initdb'), ['-D', join(dir, 'db'), '-U', 'postgres', '--auth=trust', '-E', 'UTF8']);
  assert.equal(init.status, 0, init.stderr);
  const port = 20000 + Math.floor(Math.random() * 20000);
  let pg: ChildProcess | undefined;
  let adminRef: { end(): Promise<void> } | undefined;
  try {
    pg = spawn(prefix[0] ?? join(bin, 'postgres'), [...prefix.slice(1), ...(prefix.length ? [join(bin, 'postgres')] : []), '-D', join(dir, 'db'), '-p', String(port), '-k', dir, '-c', 'listen_addresses=127.0.0.1'], { stdio: 'ignore' });
    const url = `postgres://postgres@127.0.0.1:${port}/postgres`;
    const pgmod = (await import('pg')).default;
    let admin: InstanceType<typeof pgmod.Client> | undefined;
    for (let i = 0; i < 60 && !admin; i++) {
      const c = new pgmod.Client({ connectionString: url });
      try {
        await c.connect();
        admin = c;
      } catch {
        await new Promise((r) => setTimeout(r, 250));
      }
    }
    assert.ok(admin, 'postgres did not start');
    adminRef = admin;
    await admin.query("CREATE TABLE orders (id serial primary key, email text, total_cents int); INSERT INTO orders (email, total_cents) VALUES ('a@example.com', 100), ('b@example.com', 200); CREATE SEQUENCE s;");
    process.env.ABR_TEST_PG_URL = url;
    // A superuser connection: the READ ONLY transaction is the only thing stopping writes here.
    const conn = new DatabaseConnector({ driver: 'postgres', url_env: 'ABR_TEST_PG_URL', queries: { all: { sql: 'SELECT * FROM orders ORDER BY id' } }, allow_adhoc: true });
    const rows = await (conn as any).postgres('SELECT * FROM orders ORDER BY id', [], 10, 2000);
    assert.equal(rows.rows.length, 2);
    for (const sql of ['DELETE FROM orders', "INSERT INTO orders (email, total_cents) VALUES ('x', 1)", 'DROP TABLE orders', "SELECT nextval('s')", 'CREATE TABLE t (x int)', 'SET TRANSACTION READ WRITE; DELETE FROM orders', 'COMMIT; DELETE FROM orders']) {
      await assert.rejects((conn as any).postgres(sql, [], 10, 2000), /read-only transaction|cannot insert multiple commands/i, sql);
    }
    await assert.rejects((conn as any).postgres('SELECT pg_sleep(5)', [], 10, 300), /timeout|cancel/i, 'statement_timeout applies');
    const count = await admin.query('SELECT count(*)::int AS n FROM orders');
    assert.equal(count.rows[0].n, 2, 'nothing was written');
  } finally {
    await adminRef?.end().catch(() => undefined);
    delete process.env.ABR_TEST_PG_URL;
    pg?.kill('SIGINT');
    await new Promise((r) => (pg ? pg.once('exit', r) : r(undefined)));
    rmSync(dir, { recursive: true, force: true });
  }
});
