import type { ActionResult, TargetSpec, TimelineEvent, ToolOutput } from '../contracts/types.js';

/**
 * TypeScript SDK for the ABR REST API. Thin and typed; every method maps to one tool so behaviour
 * matches MCP and the CLI. Works in Node 18+ (global fetch).
 */
export class AbrApiError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

export interface ToolResult<T = Record<string, unknown>> {
  data: T & { status: string; error?: { code: string; message: string; hint?: string } };
  images?: ToolOutput['images'];
}

/**
 * One entry of GET /v1/tools. Every field here is sent by the server on every
 * tool (see ToolDef in ../service/service.ts, where title and annotations are
 * both required), so none of them is optional. input_schema is the tool's Zod
 * schema converted to JSON Schema: it is the only place the argument shapes
 * are published, so it is what a caller reads before building an input.
 */
export interface ToolDescriptor {
  name: string;
  title: string;
  description: string;
  annotations: { readOnlyHint?: boolean; destructiveHint?: boolean; idempotentHint?: boolean; openWorldHint?: boolean };
  input_schema: unknown;
}

export class AbrClient {
  constructor(
    readonly baseUrl: string,
    private readonly token: string,
  ) {}

  private async req(method: string, path: string, body?: unknown): Promise<Response> {
    const r = await fetch(this.baseUrl.replace(/\/$/, '') + path, {
      method,
      headers: { authorization: `Bearer ${this.token}`, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (!r.ok) throw new AbrApiError(r.status, `${method} ${path}: ${r.status} ${await r.text()}`);
    return r;
  }

  /** Call any tool by name. */
  async call<T = Record<string, unknown>>(tool: string, input: Record<string, unknown> = {}): Promise<ToolResult<T>> {
    return (await (await this.req('POST', `/v1/tools/${tool}`, input)).json()) as ToolResult<T>;
  }

  async tools(): Promise<ToolDescriptor[]> {
    return ((await (await this.req('GET', '/v1/tools')).json()) as { tools: ToolDescriptor[] }).tools;
  }

  // ---- typed conveniences
  createSession(input: { allowed_origins?: string[]; start_url?: string; permission_level?: string; acceptance_criteria?: string[]; task_id?: string; label?: string; device?: string; viewport?: { width: number; height: number }; side_effect_policy?: string; secrets?: string[] } = {}) {
    return this.call<{ session_id: string; capabilities: Record<string, unknown>; warnings: string[] }>('browser_session_create', input);
  }
  navigate(session_id: string, url: string, extra: Record<string, unknown> = {}) {
    return this.call<ActionResult & { http_status?: number }>('browser_navigate', { session_id, url, ...extra });
  }
  observe(session_id: string, mode: 'summary' | 'interactive' | 'visual' | 'dom' | 'diagnostic' | 'full' = 'summary', extra: Record<string, unknown> = {}) {
    return this.call('browser_observe', { session_id, mode, ...extra });
  }
  find(session_id: string, description: string, extra: Record<string, unknown> = {}) {
    return this.call<{ candidates: Array<Record<string, unknown>> }>('browser_find', { session_id, description, ...extra });
  }
  act(session_id: string, action: string, target?: TargetSpec, extra: Record<string, unknown> = {}) {
    return this.call<ActionResult>('browser_act', { session_id, action, target, ...extra });
  }
  assert(session_id: string, checks: Array<Record<string, unknown>>, extra: { criterion_id?: string; timeout_ms?: number } = {}) {
    return this.call<{ verdict: string; results: unknown[]; evidence_refs: string[] }>('browser_assert', { session_id, checks, ...extra });
  }
  screenshot(session_id: string, kind: 'viewport' | 'full_page' | 'element' = 'viewport', extra: Record<string, unknown> = {}) {
    return this.call<{ screenshot_id?: string; artifact: Record<string, unknown> }>('browser_screenshot', { session_id, kind, inline: false, ...extra });
  }
  network(session_id: string, extra: Record<string, unknown> = {}) {
    return this.call('browser_network', { session_id, ...extra });
  }
  console(session_id: string, extra: Record<string, unknown> = {}) {
    return this.call('browser_console', { session_id, ...extra });
  }
  report(session_id: string, format: 'json' | 'markdown' | 'both' = 'both') {
    return this.call<{ report: Record<string, unknown>; markdown: string }>('browser_report', { session_id, format });
  }
  close(session_id: string) {
    return this.call('browser_session_close', { session_id });
  }

  async sessions(): Promise<Array<Record<string, unknown>>> {
    return ((await (await this.req('GET', '/v1/sessions')).json()) as { sessions: Array<Record<string, unknown>> }).sessions;
  }

  async artifact(session_id: string, artifact_id: string): Promise<{ data: Buffer; mime: string; sha256: string }> {
    const r = await this.req('GET', `/v1/sessions/${session_id}/artifacts/${artifact_id}`);
    return { data: Buffer.from(await r.arrayBuffer()), mime: r.headers.get('content-type') ?? '', sha256: r.headers.get('x-sha256') ?? '' };
  }

  // ---- operator-only (requires the operator token)
  async approvals(status?: string): Promise<Array<Record<string, unknown>>> {
    return ((await (await this.req('GET', `/v1/approvals${status ? `?status=${status}` : ''}`)).json()) as { approvals: Array<Record<string, unknown>> }).approvals;
  }
  async decide(approval_id: string, decision: 'approved' | 'rejected', note?: string): Promise<Record<string, unknown>> {
    return (await (await this.req('POST', `/v1/approvals/${approval_id}`, { decision, note })).json()) as Record<string, unknown>;
  }
  async control(session_id: string, op: 'pause' | 'resume' | 'cancel'): Promise<Record<string, unknown>> {
    return (await (await this.req('POST', `/v1/sessions/${session_id}/control`, { op })).json()) as Record<string, unknown>;
  }

  /** Live session events over SSE. Stop by calling the returned abort(). */
  events(session_id: string, onEvent: (e: TimelineEvent) => void, since = 0): { abort: () => void; done: Promise<void> } {
    const ac = new AbortController();
    const done = (async () => {
      const r = await fetch(`${this.baseUrl.replace(/\/$/, '')}/v1/sessions/${session_id}/stream?since=${since}`, { headers: { authorization: `Bearer ${this.token}` }, signal: ac.signal });
      if (!r.ok || !r.body) throw new AbrApiError(r.status, 'stream failed');
      const reader = r.body.getReader();
      const dec = new TextDecoder();
      let buf = '';
      for (;;) {
        const { value, done: d } = await reader.read();
        if (d) break;
        buf += dec.decode(value, { stream: true });
        let i;
        while ((i = buf.indexOf('\n\n')) >= 0) {
          const chunk = buf.slice(0, i);
          buf = buf.slice(i + 2);
          const line = chunk.split('\n').find((l) => l.startsWith('data: '));
          if (line) onEvent(JSON.parse(line.slice(6)) as TimelineEvent);
        }
      }
    })().catch((e: Error) => {
      if (e.name !== 'AbortError') throw e;
    });
    return { abort: () => ac.abort(), done };
  }
}
