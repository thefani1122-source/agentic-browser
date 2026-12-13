import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { isIP } from 'node:net';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { AbrError } from '../contracts/types.js';
import { mayAccess, type BrowserService } from '../service/service.js';
import { SENSITIVE_MASK_SELECTORS, type Session } from '../session/session.js';
import { logger } from '../util/log.js';
import { CONSOLE_HTML } from './console.js';

/**
 * REST + Server-Sent Events API (spec §4.3 A; docs/deployment.md, "Transport").
 *
 * Principals: the operator token (everything, including approvals, grants and live view), the agent
 * token, and optional named agent tokens (tokens.json "agents": {"ci": "...", "bot": "..."}). A
 * session belongs to the agent principal that created it; other agent principals get 404 for it.
 *
 * Transport: binds to 127.0.0.1 by default. A non-loopback bind needs TLS (--tls-cert/--tls-key) or
 * --behind-tls-proxy, in which case every request must arrive with X-Forwarded-Proto: https.
 * Long-lived tokens are only accepted in the Authorization header. EventSource and <img> clients
 * use short-lived tickets bound to one session, one endpoint and one principal.
 */
export interface Tokens {
  agent: string;
  operator: string;
  /** Additional agent principals: name -> token. */
  agents?: Record<string, string>;
}

export interface HttpOptions {
  tls?: { cert: Buffer | string; key: Buffer | string };
  /** A trusted reverse proxy terminates TLS; plain-HTTP requests that did not come through it are refused. */
  behindTlsProxy?: boolean;
  /** Per client address: failed authentications allowed per minute (default 20). */
  authFailuresPerMinute?: number;
  /** Per principal: requests per minute (default 1200). */
  requestsPerMinute?: number;
  /** Ticket lifetime (default 60 s). */
  ticketTtlMs?: number;
}

const LOOPBACK = new Set(['127.0.0.1', '::1', 'localhost', '::ffff:127.0.0.1']);
export function isLoopbackHost(host: string): boolean {
  const h = host.replace(/^\[|\]$/g, '');
  if (LOOPBACK.has(h)) return true;
  return isIP(h) === 4 && h.startsWith('127.');
}

/** Refuse plain HTTP on a non-loopback interface (tokens would cross the network in clear text). */
export function assertTransportSafe(host: string, opts: HttpOptions): void {
  if (isLoopbackHost(host) || opts.tls || opts.behindTlsProxy) return;
  throw new Error(
    `refusing to serve plain HTTP on ${host}: bearer tokens would cross the network unencrypted. ` +
      'Use --tls-cert/--tls-key, or --behind-tls-proxy when a trusted reverse proxy terminates TLS, or bind to 127.0.0.1.',
  );
}

export function loadOrCreateTokens(dataDir: string): Tokens {
  const envA = process.env.ABR_AGENT_TOKEN;
  const envO = process.env.ABR_OPERATOR_TOKEN;
  if (envA && envO) return { agent: envA, operator: envO };
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const file = join(dataDir, 'tokens.json');
  if (existsSync(file)) {
    const t = JSON.parse(readFileSync(file, 'utf8')) as Tokens;
    return { agent: envA ?? t.agent, operator: envO ?? t.operator, agents: t.agents };
  }
  const t = { agent: envA ?? `abr_agent_${randomBytes(24).toString('base64url')}`, operator: envO ?? `abr_op_${randomBytes(24).toString('base64url')}` };
  writeFileSync(file, JSON.stringify(t, null, 2), { mode: 0o600 });
  return t;
}

function eq(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

const SECURITY_HEADERS: Record<string, string> = {
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'referrer-policy': 'no-referrer',
  'cross-origin-resource-policy': 'same-origin',
  'cross-origin-opener-policy': 'same-origin',
  'permissions-policy': 'camera=(), microphone=(), geolocation=()',
  'cache-control': 'no-store',
};

function send(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

/** Fixed-window counters; small and dependency-free. */
class RateLimiter {
  private windows = new Map<string, { start: number; n: number }>();
  constructor(private perMinute: number) {}
  hit(key: string): boolean {
    const now = Date.now();
    const w = this.windows.get(key);
    if (!w || now - w.start >= 60_000) {
      this.windows.set(key, { start: now, n: 1 });
      if (this.windows.size > 10_000) for (const [k, v] of this.windows) if (now - v.start >= 60_000) this.windows.delete(k);
      return true;
    }
    w.n++;
    return w.n <= this.perMinute;
  }
  count(key: string): number {
    const w = this.windows.get(key);
    return w && Date.now() - w.start < 60_000 ? w.n : 0;
  }
}

interface Ticket {
  session_id: string;
  kind: 'stream' | 'live';
  principal: string;
  expires: number;
}

async function body(req: IncomingMessage, limit = 25 * 1024 * 1024): Promise<unknown> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > limit) throw new Error('body too large');
    chunks.push(c as Buffer);
  }
  const s = Buffer.concat(chunks).toString('utf8');
  return s ? JSON.parse(s) : {};
}

export function createHttpServer(service: BrowserService, tokens: Tokens, opts: HttpOptions = {}): Server {
  const principals: Array<[string, string]> = [
    ['operator', tokens.operator],
    ['agent', tokens.agent],
    ...Object.entries(tokens.agents ?? {}).map(([n, t]) => [`agent:${n}`, t] as [string, string]),
  ];
  for (const [n, t] of principals) if (!t || t.length < 24) throw new Error(`token for ${n} is missing or shorter than 24 characters`);
  const authFail = new RateLimiter(opts.authFailuresPerMinute ?? 20);
  const perPrincipal = new RateLimiter(opts.requestsPerMinute ?? 1200);
  const tickets = new Map<string, Ticket>();
  const ttl = opts.ticketTtlMs ?? 60_000;

  const bearer = (req: IncomingMessage): string | undefined => {
    const h = req.headers.authorization ?? '';
    if (!h.startsWith('Bearer ')) return undefined;
    const tok = h.slice(7);
    for (const [name, t] of principals) if (eq(tok, t)) return name;
    return undefined;
  };
  const ticketPrincipal = (url: URL, sessionId: string, kind: Ticket['kind']): string | undefined => {
    const id = url.searchParams.get('ticket');
    if (!id) return undefined;
    const t = tickets.get(id);
    if (!t) return undefined;
    if (t.expires < Date.now()) {
      tickets.delete(id);
      return undefined;
    }
    return t.session_id === sessionId && t.kind === kind ? t.principal : undefined;
  };
  const sessionFor = (id: string, principal: string): Session => {
    const s = service.manager.get(id);
    if (!mayAccess(principal, s)) throw Object.assign(new Error(`No session ${id}`), { code: 'SESSION_NOT_FOUND' });
    return s;
  };
  const sweep = setInterval(() => {
    const now = Date.now();
    for (const [k, t] of tickets) if (t.expires < now) tickets.delete(k);
  }, 30_000);
  sweep.unref();

  const handler = async (req: IncomingMessage, res: ServerResponse) => {
    for (const [k, v] of Object.entries(SECURITY_HEADERS)) res.setHeader(k, v);
    if (opts.tls) res.setHeader('strict-transport-security', 'max-age=31536000');
    const url = new URL(req.url ?? '/', 'http://localhost');
    const p = url.pathname;
    const client = req.socket.remoteAddress ?? 'unknown';
    try {
      if (req.method === 'GET' && p === '/healthz') return send(res, 200, { ok: true });
      if (opts.behindTlsProxy && !opts.tls && String(req.headers['x-forwarded-proto'] ?? '').split(',')[0].trim() !== 'https') {
        return send(res, 421, { error: 'this server only accepts requests forwarded by its TLS proxy (X-Forwarded-Proto: https)' });
      }
      if (req.method === 'GET' && (p === '/console' || p === '/console/')) {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'content-security-policy': "default-src 'self'; img-src 'self' data:; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'" });
        return res.end(CONSOLE_HTML);
      }
      if (url.searchParams.has('token')) return send(res, 400, { error: 'tokens are not accepted in URLs; use the Authorization header, or a ticket from POST /v1/sessions/<id>/tickets' });

      // Authenticate: header, or (only for stream/live) a ticket bound to that session and endpoint.
      const ticketM = p.match(/^\/v1\/sessions\/([A-Za-z0-9_-]+)\/(stream|live\.png)$/);
      let who = bearer(req);
      if (!who && ticketM && req.method === 'GET') who = ticketPrincipal(url, ticketM[1], ticketM[2] === 'stream' ? 'stream' : 'live');
      if (!who) {
        if (authFail.count(client) >= (opts.authFailuresPerMinute ?? 20)) {
          res.setHeader('retry-after', '60');
          return send(res, 429, { error: 'too many failed authentications' });
        }
        authFail.hit(client);
        return send(res, 401, { error: 'missing or invalid credentials' });
      }
      if (!perPrincipal.hit(who)) {
        res.setHeader('retry-after', '60');
        return send(res, 429, { error: 'rate limit exceeded' });
      }

      const tkM = p.match(/^\/v1\/sessions\/([A-Za-z0-9_-]+)\/tickets$/);
      if (tkM && req.method === 'POST') {
        if (!req.headers.authorization) return send(res, 401, { error: 'tickets are issued only to header-authenticated callers' });
        const b = (await body(req, 4096)) as { kind?: string };
        const kind = b.kind === 'live' ? 'live' : b.kind === 'stream' ? 'stream' : undefined;
        if (!kind) return send(res, 400, { error: 'kind must be "stream" or "live"' });
        if (kind === 'live' && who !== 'operator') return send(res, 403, { error: 'operator token required' });
        sessionFor(tkM[1], who);
        const id = randomBytes(24).toString('base64url');
        const t: Ticket = { session_id: tkM[1], kind, principal: who, expires: Date.now() + ttl };
        tickets.set(id, t);
        return send(res, 200, { ticket: id, kind, session_id: t.session_id, expires_at: new Date(t.expires).toISOString(), url: `/v1/sessions/${t.session_id}/${kind === 'live' ? 'live.png' : 'stream'}?ticket=${id}` });
      }

      if (req.method === 'GET' && p === '/v1/tools') {
        return send(res, 200, { tools: service.list().map((t) => ({ name: t.name, title: t.title, description: t.description, annotations: t.annotations, input_schema: z.toJSONSchema(t.schema, { io: 'input' }) })) });
      }
      const toolM = p.match(/^\/v1\/tools\/([a-z_]+)$/);
      if (req.method === 'POST' && toolM) {
        const input = await body(req);
        const out = await service.call(toolM[1], input, { principal: who });
        return send(res, 200, out);
      }
      if (req.method === 'GET' && p === '/v1/sessions') return send(res, 200, { sessions: service.visibleSessions(who).map((s) => s.summary()) });

      const sessM = p.match(/^\/v1\/sessions\/([A-Za-z0-9_-]+)\/(stream|live\.png|control|artifacts\/([A-Za-z0-9_-]+))$/);
      if (sessM) {
        const s = sessionFor(sessM[1], who);
        const sub = sessM[2];
        if (sub === 'stream' && req.method === 'GET') {
          res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive' });
          const since = Number(url.searchParams.get('since') ?? 0);
          for (const e of s.timeline.since(since)) res.write(`id: ${e.seq}\ndata: ${JSON.stringify(e)}\n\n`);
          const on = (e: unknown) => res.write(`id: ${(e as { seq: number }).seq}\ndata: ${JSON.stringify(e)}\n\n`);
          s.timeline.on('event', on);
          const ping = setInterval(() => res.write(': ping\n\n'), 15000);
          req.on('close', () => {
            clearInterval(ping);
            s.timeline.off('event', on);
          });
          return;
        }
        if (sub === 'live.png' && req.method === 'GET') {
          if (who !== 'operator') return send(res, 403, { error: 'operator token required' });
          // Live view frames are not stored as artifacts.
          try {
            s.ensureUsable('read');
            const buf = await s.activeTab().page.screenshot({ mask: [s.activeTab().page.locator(SENSITIVE_MASK_SELECTORS)], timeout: 3000 });
            res.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'no-store' });
            return res.end(buf);
          } catch (e) {
            return send(res, 409, { error: (e as Error).message.split('\n')[0] });
          }
        }
        if (sub === 'control' && req.method === 'POST') {
          if (who !== 'operator') return send(res, 403, { error: 'operator token required' });
          const { op } = (await body(req)) as { op?: string };
          if (op === 'pause' && s.state === 'active') s.state = 'paused';
          else if (op === 'resume' && s.state === 'paused') s.state = 'active';
          else if (op === 'cancel') await s.close('cancelled');
          else return send(res, 400, { error: `cannot ${op} a session that is ${s.state}` });
          s.timeline.append?.('operator_control', { op });
          return send(res, 200, { session_id: s.id, state: s.state });
        }
        if (sessM[3] && req.method === 'GET') {
          const { meta, data } = s.artifacts.read(sessM[3]);
          res.writeHead(200, { 'content-type': meta.mime, 'content-length': data.length, 'x-sha256': meta.sha256, 'content-disposition': `attachment; filename="${meta.artifact_id}"`, 'x-content-type-options': 'nosniff' });
          return res.end(data);
        }
      }
      // ---- operator task grants (network permissions); agents can never create or change them
      if (p === '/v1/grants' || p.startsWith('/v1/grants/')) {
        if (who !== 'operator') return send(res, 403, { error: 'operator token required: agents cannot grant network permissions' });
        if (req.method === 'GET' && p === '/v1/grants') return send(res, 200, { grants: [...service.manager.grants.values()] });
        if (req.method === 'POST' && p === '/v1/grants') {
          const b = (await body(req)) as Record<string, unknown>;
          const str = (v: unknown) => (Array.isArray(v) ? v.map(String) : undefined);
          if (typeof b.task_id !== 'string' || !b.task_id) return send(res, 400, { error: 'task_id is required' });
          const g = service.manager.grant({
            task_id: b.task_id,
            allowed_origins: str(b.allowed_origins),
            private_origins: str(b.private_origins),
            test_origins: str(b.test_origins),
            expires_at: typeof b.expires_at === 'string' ? b.expires_at : undefined,
            note: typeof b.note === 'string' ? b.note.slice(0, 500) : undefined,
            granted_by: 'operator',
          });
          return send(res, 200, { grant: g });
        }
        const gm = p.match(/^\/v1\/grants\/([A-Za-z0-9_.:-]+)$/);
        if (req.method === 'DELETE' && gm) return send(res, 200, { revoked: service.manager.revokeGrant(gm[1]) });
        return send(res, 404, { error: 'not found' });
      }
      if (req.method === 'GET' && p === '/v1/approvals') {
        if (who !== 'operator') return send(res, 403, { error: 'operator token required' });
        const status = url.searchParams.get('status') as 'pending' | undefined;
        return send(res, 200, { approvals: service.manager.approvals.list({ status: status ?? undefined, session_id: url.searchParams.get('session_id') ?? undefined }) });
      }
      const apM = p.match(/^\/v1\/approvals\/([A-Za-z0-9_-]+)$/);
      if (apM && req.method === 'POST') {
        if (who !== 'operator') return send(res, 403, { error: 'operator token required: agents cannot approve their own actions' });
        const b = (await body(req)) as { decision?: string; note?: string; by?: string };
        if (b.decision !== 'approved' && b.decision !== 'rejected') return send(res, 400, { error: 'decision must be "approved" or "rejected"' });
        const a = service.manager.approvals.decide(apM[1], b.decision, b.by ?? 'operator', b.note);
        const s = service.manager.sessions.get(a.session_id);
        s?.timeline.append('approval_decided', { approval_id: a.approval_id, decision: a.status, by: a.decided_by });
        return send(res, 200, { approval: a });
      }
      return send(res, 404, { error: 'not found' });
    } catch (e) {
      const err = e as Error & { code?: string };
      if (res.headersSent) {
        res.destroy();
        return;
      }
      if (err instanceof SyntaxError || err.message === 'body too large') return send(res, 400, { error: err.message === 'body too large' ? 'body too large' : 'invalid JSON body' });
      if (err instanceof AbrError || err.code === 'SESSION_NOT_FOUND') {
        return send(res, err.code === 'SESSION_NOT_FOUND' || err.code === 'ARTIFACT_NOT_FOUND' ? 404 : 400, { error: err.message, code: err.code });
      }
      // Unexpected: log the detail server-side under an id; the client gets the id only.
      const error_id = randomUUID();
      logger.error('http internal error', { error_id, path: p, error: err.message?.split('\n')[0] });
      return send(res, 500, { error: 'internal error', error_id });
    }
  };
  return opts.tls ? createHttpsServer({ cert: opts.tls.cert, key: opts.tls.key, minVersion: 'TLSv1.2' }, handler) : createServer(handler);
}

export async function listen(server: Server, port: number, host: string): Promise<number> {
  return new Promise((resolveP, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => resolveP((server.address() as { port: number }).port));
  });
}
