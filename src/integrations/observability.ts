/**
 * Observability connectors: server logs, read-only database, OpenTelemetry traces, metrics and
 * deployment health. Each is a provider adapter configured by the operator (ConnectorsConfig).
 *
 * Security model, common to every connector:
 *  - The agent chooses a connector, an operation and a NAME (a log source, a query, a target). It
 *    never supplies a URL, file path, SQL text (unless the operator enables ad-hoc SQL) or
 *    credential, so a connector cannot be pointed at an arbitrary host or file (no SSRF / LFI).
 *  - Credentials are read from environment variables named in the config, never from the config
 *    file itself, and are never returned or written to evidence.
 *  - Output is bounded, then redacted (session redactor plus server secret values) before it is
 *    returned or stored as an artifact.
 *  - Results become evidence with source "integration" and the exact provider that produced them.
 *    Nothing is synthesised: an unreachable provider is an error, not an empty result.
 *  - An unconfigured connector reports connected:false and refuses to run.
 */
import { closeSync, openSync, readSync, statSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { AbrError } from '../contracts/types.js';
import type { IntegrationStatus } from '../evidence/report.js';
import type { Session } from '../session/session.js';
import { redactValues, serverSecretValues } from './command-runner.js';
import type { DiagnosticConnector } from './index.js';

// ------------------------------------------------------------------ configuration

export interface LogSource {
  /** File the application writes. JSON Lines are parsed; other lines are matched as text. */
  path: string;
  format?: 'jsonl' | 'text';
}
export interface DatabaseConfig {
  driver: 'sqlite' | 'postgres';
  /** sqlite: database file (opened read-only). */
  path?: string;
  /** postgres: name of the environment variable holding the connection string. */
  url_env?: string;
  /** Operator-defined queries the agent may run by name; $1.. parameters are bound, never interpolated. */
  queries?: Record<string, { sql: string; params?: string[] }>;
  /** Let the agent send its own single read-only statement. Off by default. */
  allow_adhoc?: boolean;
  max_rows?: number;
  statement_timeout_ms?: number;
}
export interface TracingConfig {
  /** otlp_file: the OpenTelemetry Collector file exporter (OTLP/JSON lines). jaeger: Jaeger query HTTP API. */
  provider: 'otlp_file' | 'jaeger';
  path?: string;
  base_url?: string;
  token_env?: string;
  /** Origins whose requests get a W3C traceparent header derived from the session/action. */
  propagate_origins?: string[];
}
export interface MetricsConfig {
  /** Prometheus HTTP API (instant queries). */
  prometheus_url?: string;
  token_env?: string;
  /** Named PromQL queries the agent may run; ad-hoc PromQL only with allow_adhoc. */
  queries?: Record<string, string>;
  allow_adhoc?: boolean;
  /** Named Prometheus text-exposition endpoints to scrape directly (e.g. the app's /metrics). */
  scrape_targets?: Record<string, string>;
}
export interface DeploymentConfig {
  /** Named health/version endpoints. */
  targets: Record<string, { url: string; token_env?: string; expect_status?: number }>;
}
export interface ConnectorsConfig {
  logs?: { sources: Record<string, LogSource>; max_bytes?: number };
  database?: DatabaseConfig;
  tracing?: TracingConfig;
  metrics?: MetricsConfig;
  deployment?: DeploymentConfig;
}

// ------------------------------------------------------------------ shared helpers

const MAX_RESULT_CHARS = 200_000;

function str(v: unknown, name: string, required = true): string | undefined {
  if (v === undefined || v === null || v === '') {
    if (required) throw new AbrError('INVALID_INPUT', `"${name}" is required`);
    return undefined;
  }
  if (typeof v !== 'string') throw new AbrError('INVALID_INPUT', `"${name}" must be a string`);
  return v;
}

function pick<T>(map: Record<string, T> | undefined, name: string | undefined, what: string): T {
  if (!name || !map || !Object.prototype.hasOwnProperty.call(map, name)) {
    throw new AbrError('BLOCKED_BY_POLICY', `${what} "${name ?? ''}" is not configured by the operator`, { hint: `Configured: ${Object.keys(map ?? {}).join(', ') || 'none'}` });
  }
  return map[name]!;
}

function secretFromEnv(envName: string | undefined): string | undefined {
  if (!envName) return undefined;
  const v = process.env[envName];
  if (!v) throw new AbrError('INVALID_CONFIG', `environment variable ${envName} (named in the connector config) is not set`);
  return v;
}

/** Redact, bound and record a connector result as evidence plus an artifact. */
function record(session: Session, connector: string, op: string, provider: string, data: unknown, status: 'PASS' | 'FAIL' | 'INFO', summary: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  const secrets = serverSecretValues();
  // Structured redaction first (sensitive keys such as password_hash, tokens, cookies), then
  // value patterns and the server's own secret values over the serialised text.
  let text = session.redactor.text(redactValues(JSON.stringify(session.redactor.json(data), null, 1), secrets));
  const truncated = text.length > MAX_RESULT_CHARS;
  if (truncated) text = text.slice(0, MAX_RESULT_CHARS);
  const art = session.artifacts.put(Buffer.from(text), { kind: 'integration_result', mime: 'application/json', description: `${connector}.${op} via ${provider}` });
  const ev = session.addEvidence({
    source: 'integration',
    kind: `${connector}:${op}`,
    artifact_id: art.artifact_id,
    sha256: art.sha256,
    assertion: status === 'INFO' ? undefined : { status, check: { connector, op }, observed: extra },
    summary: `${connector}.${op} (${provider}): ${summary}`,
  });
  session.timeline.append('integration_run', { connector, op, provider, evidence_id: ev.evidence_id, truncated });
  let parsed: unknown;
  try {
    parsed = truncated ? text : JSON.parse(text);
  } catch {
    parsed = text;
  }
  return { connector, op, provider, result: parsed, truncated, artifact_id: art.artifact_id, evidence_id: ev.evidence_id, summary, ...extra };
}

async function httpGet(url: string, token: string | undefined, timeoutMs = 10_000): Promise<{ status: number; headers: Headers; body: string; ms: number }> {
  const t0 = Date.now();
  let res: Response;
  try {
    res = await fetch(url, { headers: token ? { authorization: `Bearer ${token}` } : {}, signal: AbortSignal.timeout(timeoutMs), redirect: 'manual' });
  } catch (e) {
    throw new AbrError('INTEGRATION_UNAVAILABLE', `provider unreachable: ${(e as Error).message.split('\n')[0]}`, { recoverable: true });
  }
  const body = (await res.text()).slice(0, 2_000_000);
  return { status: res.status, headers: res.headers, body, ms: Date.now() - t0 };
}

/** W3C trace id for a session/action. Deterministic, so reports can name the trace of each action. */
export function traceIdFor(sessionId: string, actionId?: string): string {
  return createHash('sha256').update(`${sessionId}:${actionId ?? 'session'}`).digest('hex').slice(0, 32);
}

export function traceparentFor(sessionId: string, actionId?: string): string {
  const span = createHash('sha256').update(`${sessionId}:${actionId ?? 'session'}:${Date.now()}:${Math.random()}`).digest('hex').slice(0, 16);
  return `00-${traceIdFor(sessionId, actionId)}-${span}-01`;
}

// ------------------------------------------------------------------ logs

/** Reads the tail of operator-named log files. Correlates by trace id, request id or text. */
export class LogConnector implements DiagnosticConnector {
  id = 'server-logs';
  kind = 'server_logs' as const;
  constructor(private cfg: NonNullable<ConnectorsConfig['logs']>) {}
  status(): IntegrationStatus {
    return { id: this.id, kind: this.kind, connected: true, note: `log files: ${Object.keys(this.cfg.sources).join(', ')}` };
  }
  operations(): string[] {
    return ['search'];
  }
  async run(session: Session, op: string, params: Record<string, unknown>): Promise<Record<string, unknown>> {
    if (op !== 'search') throw new AbrError('INVALID_INPUT', `unknown operation ${op}; use search`);
    const name = str(params.source, 'source');
    const src = pick(this.cfg.sources, name, 'log source');
    const contains = str(params.contains, 'contains', false);
    const traceId = str(params.trace_id, 'trace_id', false) ?? (params.current_session_trace ? traceIdFor(session.id) : undefined);
    const level = str(params.level, 'level', false)?.toLowerCase();
    const sinceMs = params.since ? Date.parse(String(params.since)) : Date.parse(session.createdAt);
    const limit = Math.min(Number(params.limit ?? 100), 1000);
    const maxBytes = this.cfg.max_bytes ?? 5_000_000;
    let size: number;
    try {
      size = statSync(src.path).size;
    } catch (e) {
      throw new AbrError('INTEGRATION_UNAVAILABLE', `log source ${name} is not readable: ${(e as NodeJS.ErrnoException).code ?? 'error'}`);
    }
    const start = Math.max(0, size - maxBytes);
    const buf = Buffer.alloc(size - start);
    const fd = openSync(src.path, 'r');
    try {
      readSync(fd, buf, 0, buf.length, start);
    } finally {
      closeSync(fd);
    }
    const lines = buf.toString('utf8').split('\n').slice(start > 0 ? 1 : 0).filter(Boolean);
    const out: unknown[] = [];
    let scanned = 0;
    for (const line of lines) {
      scanned++;
      let entry: Record<string, unknown> | undefined;
      if ((src.format ?? 'jsonl') === 'jsonl') {
        try {
          entry = JSON.parse(line);
        } catch {
          entry = undefined;
        }
      }
      if (traceId && !line.includes(traceId)) continue;
      if (contains && !line.toLowerCase().includes(contains.toLowerCase())) continue;
      if (entry) {
        const ts = Date.parse(String(entry.ts ?? entry.time ?? entry.timestamp ?? ''));
        if (Number.isFinite(sinceMs) && Number.isFinite(ts) && ts < sinceMs) continue;
        if (level && String(entry.level ?? entry.severity ?? '').toLowerCase() !== level) continue;
      } else if (level && !line.toLowerCase().includes(level)) continue;
      out.push(entry ?? line);
    }
    const matched = out.slice(-limit);
    const errors = matched.filter((e) => typeof e === 'object' && e && /error|fatal/i.test(String((e as Record<string, unknown>).level ?? ''))).length;
    return record(session, this.id, op, `file:${name}`, matched, 'INFO', `${matched.length} of ${scanned} lines matched${errors ? `, ${errors} at error level` : ''}${start > 0 ? ` (last ${maxBytes} bytes)` : ''}`, { matched: matched.length, scanned, error_entries: errors });
  }
}

// ------------------------------------------------------------------ database

// Statement keywords and server functions that write, change session state or reach outside the
// database. Column names that collide (rare) need a named query with an alias.
const WRITE_SQL = /\b(insert|update|delete|merge|upsert|create|alter|drop|truncate|grant|revoke|attach|detach|vacuum|reindex|copy|call|lock|refresh|cluster|pragma|begin|commit|rollback|savepoint|prepare|execute|listen|notify|unlisten|discard|set_config|nextval|setval|pg_read_file|pg_read_binary_file|pg_ls_dir|pg_stat_file|lo_import|lo_export|lo_unlink|dblink\w*|pg_terminate_backend|pg_cancel_backend|pg_reload_conf|pg_sleep\w*|load_extension)\b/i;

/** Defence in depth only: the enforced boundary is the read-only connection/transaction. */
function assertSingleReadStatement(sql: string): void {
  const s = sql.replace(/--[^\n]*|\/\*[\s\S]*?\*\//g, ' ').trim().replace(/;\s*$/, '');
  if (s.includes(';')) throw new AbrError('BLOCKED_BY_POLICY', 'only a single statement is allowed');
  if (!/^(select|with|explain|values|table|show)\b/i.test(s)) throw new AbrError('BLOCKED_BY_POLICY', 'only read statements (SELECT/WITH/EXPLAIN) are allowed');
  if (WRITE_SQL.test(s.replace(/'(?:[^']|'')*'/g, "''"))) throw new AbrError('BLOCKED_BY_POLICY', 'the statement contains a write or session keyword');
}

/**
 * Read-only database access. sqlite: the file is opened with readOnly (the engine refuses writes).
 * postgres: every query runs in BEGIN READ ONLY with a statement_timeout and is rolled back; the
 * operator should also use a role that only has SELECT. Never give this connector a role with
 * write privileges on a production database.
 */
export class DatabaseConnector implements DiagnosticConnector {
  id = 'database';
  kind = 'database' as const;
  constructor(private cfg: DatabaseConfig) {
    if (cfg.driver === 'sqlite' && !cfg.path) throw new AbrError('INVALID_CONFIG', 'database.path is required for sqlite');
    if (cfg.driver === 'postgres' && !cfg.url_env) throw new AbrError('INVALID_CONFIG', 'database.url_env (an environment variable name) is required for postgres');
    for (const [n, q] of Object.entries(cfg.queries ?? {})) {
      try {
        assertSingleReadStatement(q.sql);
      } catch (e) {
        throw new AbrError('INVALID_CONFIG', `database query "${n}": ${(e as Error).message}`);
      }
    }
  }
  status(): IntegrationStatus {
    return { id: this.id, kind: this.kind, connected: true, note: `${this.cfg.driver} (read-only); queries: ${Object.keys(this.cfg.queries ?? {}).join(', ') || 'none'}${this.cfg.allow_adhoc ? '; ad-hoc read statements allowed' : ''}` };
  }
  operations(): string[] {
    return this.cfg.allow_adhoc ? ['query', 'adhoc'] : ['query'];
  }
  async run(session: Session, op: string, params: Record<string, unknown>): Promise<Record<string, unknown>> {
    let sql: string;
    let args: unknown[] = [];
    let label: string;
    if (op === 'query') {
      const name = str(params.name, 'name')!;
      const q = pick(this.cfg.queries, name, 'database query');
      sql = q.sql;
      const given = (params.params ?? {}) as Record<string, unknown>;
      args = (q.params ?? []).map((p) => {
        const v = given[p];
        if (v === undefined) throw new AbrError('INVALID_INPUT', `parameter "${p}" is required for query ${name}`);
        if (typeof v !== 'string' && typeof v !== 'number') throw new AbrError('INVALID_INPUT', `parameter "${p}" must be a string or number`);
        return v;
      });
      label = name;
    } else if (op === 'adhoc') {
      if (!this.cfg.allow_adhoc) throw new AbrError('BLOCKED_BY_POLICY', 'ad-hoc SQL is disabled; use a named query');
      sql = str(params.sql, 'sql')!;
      label = 'adhoc';
    } else throw new AbrError('INVALID_INPUT', `unknown operation ${op}`);
    assertSingleReadStatement(sql);
    const maxRows = Math.min(this.cfg.max_rows ?? 200, 5000);
    const timeout = this.cfg.statement_timeout_ms ?? 5000;
    const rows = this.cfg.driver === 'sqlite' ? await this.sqlite(sql, args, maxRows) : await this.postgres(sql, args, maxRows, timeout);
    return record(session, this.id, op, `${this.cfg.driver}:read-only`, rows.rows, 'INFO', `${label}: ${rows.rows.length} row(s)${rows.more ? ` (limited to ${maxRows})` : ''}`, { query: label, row_count: rows.rows.length, rows_limited: rows.more });
  }

  private async sqlite(sql: string, args: unknown[], maxRows: number): Promise<{ rows: unknown[]; more: boolean }> {
    const { DatabaseSync } = await import('node:sqlite');
    let db;
    try {
      db = new DatabaseSync(this.cfg.path!, { readOnly: true });
    } catch (e) {
      throw new AbrError('INTEGRATION_UNAVAILABLE', `sqlite database cannot be opened read-only: ${(e as Error).message}`);
    }
    try {
      const stmt = db.prepare(sql);
      const rows: unknown[] = [];
      let more = false;
      for (const r of stmt.iterate(...(args as never[]))) {
        if (rows.length >= maxRows) {
          more = true;
          break;
        }
        rows.push(r);
      }
      return { rows, more };
    } catch (e) {
      throw new AbrError('INTEGRATION_ERROR', `sqlite: ${(e as Error).message}`);
    } finally {
      db.close();
    }
  }

  private async postgres(sql: string, args: unknown[], maxRows: number, timeoutMs: number): Promise<{ rows: unknown[]; more: boolean }> {
    const pg = (await import('pg')).default;
    const client = new pg.Client({ connectionString: secretFromEnv(this.cfg.url_env), statement_timeout: timeoutMs, query_timeout: timeoutMs + 1000, connectionTimeoutMillis: 5000 });
    try {
      await client.connect();
    } catch (e) {
      throw new AbrError('INTEGRATION_UNAVAILABLE', `postgres unreachable: ${(e as Error).message.split('\n')[0]}`);
    }
    try {
      await client.query('BEGIN READ ONLY');
      await client.query(`SET LOCAL statement_timeout = ${Math.floor(timeoutMs)}`);
      // Extended protocol: the server parses exactly one statement, so "SET TRANSACTION READ WRITE;
      // DELETE ..." is refused by Postgres itself, not only by assertSingleReadStatement.
      const r = await client.query({ text: sql, values: args, queryMode: 'extended' } as unknown as string);
      return { rows: r.rows.slice(0, maxRows), more: r.rows.length > maxRows };
    } catch (e) {
      throw new AbrError('INTEGRATION_ERROR', `postgres: ${(e as Error).message.split('\n')[0]}`);
    } finally {
      await client.query('ROLLBACK').catch(() => undefined);
      await client.end().catch(() => undefined);
    }
  }
}

// ------------------------------------------------------------------ tracing

interface SpanSummary {
  trace_id: string;
  span_id: string;
  parent_span_id?: string;
  name: string;
  service?: string;
  start: string;
  duration_ms: number;
  status: 'ok' | 'error' | 'unset';
  attributes: Record<string, unknown>;
  events?: unknown[];
}

function otlpAttr(a: { key: string; value: Record<string, unknown> }): [string, unknown] {
  const v = a.value ?? {};
  return [a.key, v.stringValue ?? v.intValue ?? v.doubleValue ?? v.boolValue ?? JSON.stringify(v)];
}

/** Parse OTLP/JSON (collector file exporter: one ExportTraceServiceRequest per line). */
function parseOtlpLines(text: string, traceId?: string): SpanSummary[] {
  const spans: SpanSummary[] = [];
  for (const line of text.split('\n')) {
    if (!line.trim() || (traceId && !line.includes(traceId))) continue;
    let doc: { resourceSpans?: Array<{ resource?: { attributes?: Array<{ key: string; value: Record<string, unknown> }> }; scopeSpans?: Array<{ spans?: Array<Record<string, unknown>> }> }> };
    try {
      doc = JSON.parse(line);
    } catch {
      continue;
    }
    for (const rs of doc.resourceSpans ?? []) {
      const res = Object.fromEntries((rs.resource?.attributes ?? []).map(otlpAttr));
      for (const ss of rs.scopeSpans ?? []) {
        for (const s of ss.spans ?? []) {
          if (traceId && s.traceId !== traceId) continue;
          const st = Number(s.startTimeUnixNano ?? 0) / 1e6;
          const en = Number(s.endTimeUnixNano ?? 0) / 1e6;
          const code = (s.status as { code?: number } | undefined)?.code;
          spans.push({
            trace_id: String(s.traceId),
            span_id: String(s.spanId),
            parent_span_id: s.parentSpanId ? String(s.parentSpanId) : undefined,
            name: String(s.name),
            service: res['service.name'] as string | undefined,
            start: new Date(st).toISOString(),
            duration_ms: Math.round((en - st) * 1000) / 1000,
            status: code === 2 ? 'error' : code === 1 ? 'ok' : 'unset',
            attributes: Object.fromEntries(((s.attributes as Array<{ key: string; value: Record<string, unknown> }>) ?? []).map(otlpAttr)),
            events: (s.events as unknown[] | undefined)?.length ? (s.events as unknown[]) : undefined,
          });
        }
      }
    }
  }
  return spans;
}

/** Jaeger query API response → span summaries. */
function parseJaeger(body: string): SpanSummary[] {
  const doc = JSON.parse(body) as { data?: Array<{ traceID: string; spans: Array<Record<string, unknown>>; processes: Record<string, { serviceName: string }> }> };
  const out: SpanSummary[] = [];
  for (const t of doc.data ?? []) {
    for (const s of t.spans) {
      const tags = Object.fromEntries(((s.tags as Array<{ key: string; value: unknown }>) ?? []).map((x) => [x.key, x.value]));
      out.push({
        trace_id: t.traceID,
        span_id: String(s.spanID),
        parent_span_id: ((s.references as Array<{ spanID: string }>) ?? [])[0]?.spanID,
        name: String(s.operationName),
        service: t.processes[String(s.processID)]?.serviceName,
        start: new Date(Number(s.startTime) / 1000).toISOString(),
        duration_ms: Number(s.duration) / 1000,
        status: tags.error === true || tags['otel.status_code'] === 'ERROR' ? 'error' : 'unset',
        attributes: tags,
      });
    }
  }
  return out;
}

export class TracingConnector implements DiagnosticConnector {
  id = 'tracing';
  kind = 'tracing' as const;
  constructor(private cfg: TracingConfig) {
    if (cfg.provider === 'otlp_file' && !cfg.path) throw new AbrError('INVALID_CONFIG', 'tracing.path is required for otlp_file');
    if (cfg.provider === 'jaeger' && !cfg.base_url) throw new AbrError('INVALID_CONFIG', 'tracing.base_url is required for jaeger');
  }
  status(): IntegrationStatus {
    return { id: this.id, kind: this.kind, connected: true, note: `${this.cfg.provider}${this.cfg.propagate_origins?.length ? `; traceparent propagated to ${this.cfg.propagate_origins.join(', ')}` : '; no trace propagation'}` };
  }
  operations(): string[] {
    return ['get_trace', 'action_trace'];
  }
  async run(session: Session, op: string, params: Record<string, unknown>): Promise<Record<string, unknown>> {
    let traceId: string;
    if (op === 'get_trace') {
      traceId = str(params.trace_id, 'trace_id')!.toLowerCase();
      if (!/^[0-9a-f]{32}$/.test(traceId)) throw new AbrError('INVALID_INPUT', 'trace_id must be 32 hex characters');
    } else if (op === 'action_trace') {
      const actionId = str(params.action_id, 'action_id', false);
      traceId = traceIdFor(session.id, actionId);
    } else throw new AbrError('INVALID_INPUT', `unknown operation ${op}`);
    let spans: SpanSummary[];
    let provider: string;
    if (this.cfg.provider === 'otlp_file') {
      provider = 'otlp_file';
      let text: string;
      try {
        const st = statSync(this.cfg.path!);
        const start = Math.max(0, st.size - 20_000_000);
        const buf = Buffer.alloc(st.size - start);
        const fd = openSync(this.cfg.path!, 'r');
        try {
          readSync(fd, buf, 0, buf.length, start);
        } finally {
          closeSync(fd);
        }
        text = buf.toString('utf8');
      } catch (e) {
        throw new AbrError('INTEGRATION_UNAVAILABLE', `trace file not readable: ${(e as NodeJS.ErrnoException).code ?? 'error'}`);
      }
      spans = parseOtlpLines(text, traceId);
    } else {
      provider = 'jaeger';
      const r = await httpGet(`${this.cfg.base_url!.replace(/\/$/, '')}/api/traces/${traceId}`, secretFromEnv(this.cfg.token_env));
      if (r.status === 404) spans = [];
      else if (r.status !== 200) throw new AbrError('INTEGRATION_ERROR', `jaeger answered HTTP ${r.status}`);
      else spans = parseJaeger(r.body);
    }
    spans.sort((a, b) => a.start.localeCompare(b.start));
    const errors = spans.filter((s) => s.status === 'error');
    const summary = spans.length ? `trace ${traceId}: ${spans.length} span(s), ${errors.length} error(s)${errors.length ? ` — ${errors.map((e) => `${e.service ?? '?'}:${e.name}`).slice(0, 3).join(', ')}` : ''}` : `trace ${traceId}: no spans found (the backend did not report this trace)`;
    return record(session, this.id, op, provider, spans, spans.length ? (errors.length ? 'FAIL' : 'PASS') : 'INFO', summary, { trace_id: traceId, span_count: spans.length, error_spans: errors.length });
  }
}

// ------------------------------------------------------------------ metrics

/** Parse Prometheus text exposition into samples. */
export function parsePrometheusText(text: string): Array<{ metric: string; labels: Record<string, string>; value: number }> {
  const out: Array<{ metric: string; labels: Record<string, string>; value: number }> = [];
  for (const line of text.split('\n')) {
    if (!line || line.startsWith('#')) continue;
    const m = line.match(/^([a-zA-Z_:][a-zA-Z0-9_:]*)(\{([^}]*)\})?\s+(\S+)/);
    if (!m) continue;
    const labels: Record<string, string> = {};
    for (const l of (m[3] ?? '').matchAll(/([a-zA-Z_][a-zA-Z0-9_]*)="((?:[^"\\]|\\.)*)"/g)) labels[l[1]!] = l[2]!.replace(/\\(.)/g, '$1');
    out.push({ metric: m[1]!, labels, value: Number(m[4]) });
  }
  return out;
}

export class MetricsConnector implements DiagnosticConnector {
  id = 'metrics';
  kind = 'metrics' as const;
  constructor(private cfg: MetricsConfig) {}
  status(): IntegrationStatus {
    const parts = [];
    if (this.cfg.prometheus_url) parts.push(`prometheus queries: ${Object.keys(this.cfg.queries ?? {}).join(', ') || 'none'}${this.cfg.allow_adhoc ? ' (+ad-hoc)' : ''}`);
    if (this.cfg.scrape_targets) parts.push(`scrape targets: ${Object.keys(this.cfg.scrape_targets).join(', ')}`);
    return { id: this.id, kind: this.kind, connected: parts.length > 0, note: parts.join('; ') || 'no metrics source configured' };
  }
  operations(): string[] {
    return [...(this.cfg.prometheus_url ? ['query'] : []), ...(this.cfg.scrape_targets ? ['scrape'] : [])];
  }
  async run(session: Session, op: string, params: Record<string, unknown>): Promise<Record<string, unknown>> {
    if (op === 'scrape') {
      const name = str(params.target, 'target')!;
      const url = pick(this.cfg.scrape_targets, name, 'scrape target');
      const r = await httpGet(url, undefined);
      if (r.status !== 200) throw new AbrError('INTEGRATION_ERROR', `scrape target ${name} answered HTTP ${r.status}`);
      let samples = parsePrometheusText(r.body);
      const metric = str(params.metric, 'metric', false);
      if (metric) samples = samples.filter((s) => s.metric === metric || s.metric.startsWith(`${metric}_`));
      return record(session, this.id, op, `scrape:${name}`, samples, 'INFO', `${samples.length} sample(s)${metric ? ` of ${metric}` : ''}`, { sample_count: samples.length });
    }
    if (op === 'query') {
      if (!this.cfg.prometheus_url) throw new AbrError('UNSUPPORTED', 'no Prometheus URL configured');
      let promql: string;
      let label: string;
      if (params.name) {
        label = str(params.name, 'name')!;
        promql = pick(this.cfg.queries, label, 'metrics query');
      } else {
        if (!this.cfg.allow_adhoc) throw new AbrError('BLOCKED_BY_POLICY', 'ad-hoc PromQL is disabled; use a named query');
        promql = str(params.promql, 'promql')!;
        label = 'adhoc';
      }
      const r = await httpGet(`${this.cfg.prometheus_url.replace(/\/$/, '')}/api/v1/query?query=${encodeURIComponent(promql)}`, secretFromEnv(this.cfg.token_env));
      let doc: { status?: string; data?: { result?: unknown[] }; error?: string };
      try {
        doc = JSON.parse(r.body);
      } catch {
        throw new AbrError('INTEGRATION_ERROR', `prometheus answered HTTP ${r.status} with a non-JSON body`);
      }
      if (doc.status !== 'success') throw new AbrError('INTEGRATION_ERROR', `prometheus: ${doc.error ?? `HTTP ${r.status}`}`);
      const result = doc.data?.result ?? [];
      return record(session, this.id, op, 'prometheus', result, 'INFO', `${label}: ${result.length} series`, { query: label, series: result.length });
    }
    throw new AbrError('INVALID_INPUT', `unknown operation ${op}`);
  }
}

// ------------------------------------------------------------------ deployment health

export class DeploymentConnector implements DiagnosticConnector {
  id = 'deployment';
  kind = 'deployment' as const;
  constructor(private cfg: DeploymentConfig) {}
  status(): IntegrationStatus {
    return { id: this.id, kind: this.kind, connected: true, note: `health targets: ${Object.keys(this.cfg.targets).join(', ')}` };
  }
  operations(): string[] {
    return ['health'];
  }
  async run(session: Session, op: string, params: Record<string, unknown>): Promise<Record<string, unknown>> {
    if (op !== 'health') throw new AbrError('INVALID_INPUT', `unknown operation ${op}; use health`);
    const names = params.target ? [str(params.target, 'target')!] : Object.keys(this.cfg.targets);
    const results = [];
    for (const name of names) {
      const t = pick(this.cfg.targets, name, 'health target');
      try {
        const r = await httpGet(t.url, secretFromEnv(t.token_env));
        let body: unknown = r.body.slice(0, 4000);
        try {
          body = JSON.parse(r.body);
        } catch {
          /* text body */
        }
        const b = (typeof body === 'object' && body ? body : {}) as Record<string, unknown>;
        const healthy = r.status === (t.expect_status ?? 200) && !/^(down|fail|error|unhealthy)/i.test(String(b.status ?? ''));
        results.push({ target: name, healthy, http_status: r.status, latency_ms: r.ms, version: b.version ?? r.headers.get('x-version') ?? undefined, commit: b.commit ?? undefined, body });
      } catch (e) {
        results.push({ target: name, healthy: false, error: (e as Error).message });
      }
    }
    const bad = results.filter((r) => !r.healthy);
    return record(session, this.id, op, 'http', results, bad.length ? 'FAIL' : 'PASS', bad.length ? `unhealthy: ${bad.map((b) => b.target).join(', ')}` : `${results.length} target(s) healthy`, { healthy: results.length - bad.length, unhealthy: bad.length });
  }
}
