import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import type { BrowserService } from '../service/service.js';
import { logger } from '../util/log.js';
import { CONSOLE_HTML } from './console.js';

/**
 * REST + Server-Sent Events API (spec §4.3 A). Two bearer tokens:
 *  - agent token: run tools, read sessions/events/artifacts;
 *  - operator token: everything above plus approvals and pause/resume/cancel.
 * Agents therefore cannot approve their own high-impact actions. Binds to 127.0.0.1 by default.
 */
export interface Tokens {
  agent: string;
  operator: string;
}

export function loadOrCreateTokens(dataDir: string): Tokens {
  const envA = process.env.ABR_AGENT_TOKEN;
  const envO = process.env.ABR_OPERATOR_TOKEN;
  if (envA && envO) return { agent: envA, operator: envO };
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const file = join(dataDir, 'tokens.json');
  if (existsSync(file)) {
    const t = JSON.parse(readFileSync(file, 'utf8')) as Tokens;
    return { agent: envA ?? t.agent, operator: envO ?? t.operator };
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

function send(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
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

export function createHttpServer(service: BrowserService, tokens: Tokens): Server {
  const role = (req: IncomingMessage, url: URL): 'agent' | 'operator' | undefined => {
    const h = req.headers.authorization ?? '';
    const tok = h.startsWith('Bearer ') ? h.slice(7) : (url.searchParams.get('token') ?? '');
    if (!tok) return undefined;
    if (eq(tok, tokens.operator)) return 'operator';
    if (eq(tok, tokens.agent)) return 'agent';
    return undefined;
  };

  return createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const p = url.pathname;
    try {
      if (req.method === 'GET' && p === '/healthz') return send(res, 200, { ok: true, sessions: service.manager.list().length });
      if (req.method === 'GET' && (p === '/console' || p === '/console/')) {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'content-security-policy': "default-src 'self'; img-src 'self' data:; style-src 'unsafe-inline'; script-src 'unsafe-inline'", 'x-frame-options': 'DENY' });
        return res.end(CONSOLE_HTML);
      }
      const who = role(req, url);
      if (!who) return send(res, 401, { error: 'missing or invalid bearer token' });
      // Query-string tokens are only accepted for EventSource/img endpoints that cannot set headers.
      if (!req.headers.authorization && !/\/(stream|live\.png)$/.test(p)) return send(res, 401, { error: 'use the Authorization header' });

      if (req.method === 'GET' && p === '/v1/tools') {
        return send(res, 200, { tools: service.list().map((t) => ({ name: t.name, title: t.title, description: t.description, annotations: t.annotations, input_schema: z.toJSONSchema(t.schema, { io: 'input' }) })) });
      }
      const toolM = p.match(/^\/v1\/tools\/([a-z_]+)$/);
      if (req.method === 'POST' && toolM) {
        const input = await body(req);
        const out = await service.call(toolM[1], input);
        return send(res, 200, out);
      }
      if (req.method === 'GET' && p === '/v1/sessions') return send(res, 200, { sessions: service.manager.list().map((s) => s.summary()) });

      const sessM = p.match(/^\/v1\/sessions\/([A-Za-z0-9_-]+)\/(stream|live\.png|control|artifacts\/([A-Za-z0-9_-]+))$/);
      if (sessM) {
        const s = service.manager.get(sessM[1]);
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
            const buf = await s.activeTab().page.screenshot({ mask: [s.activeTab().page.locator('input[type=password]')], timeout: 3000 });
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
      logger.warn('http error', { path: p, error: err.message });
      return send(res, err.code === 'SESSION_NOT_FOUND' || err.code === 'ARTIFACT_NOT_FOUND' ? 404 : 400, { error: err.message, code: err.code });
    }
  });
}

export async function listen(server: Server, port: number, host: string): Promise<number> {
  return new Promise((resolveP, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => resolveP((server.address() as { port: number }).port));
  });
}
