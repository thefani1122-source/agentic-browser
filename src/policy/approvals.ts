import { EventEmitter } from 'node:events';
import { AbrError } from '../contracts/types.js';
import { newId, nowIso, sha256 } from '../util/ids.js';

/**
 * Human approvals for high-impact actions (spec §11.7). An approval is bound to a hash of the exact
 * action (session, page origin+path, action type, resolved target, value digest), is single-use and
 * expires. Agents can request and poll; only the operator channel can decide.
 */
export type ApprovalStatus = 'pending' | 'approved' | 'rejected' | 'expired' | 'consumed';

export interface ApprovalRequest {
  approval_id: string;
  session_id: string;
  task_id: string;
  status: ApprovalStatus;
  created_at: string;
  expires_at: string;
  decided_at?: string;
  decided_by?: string;
  note?: string;
  binding: string;
  summary: string;
  details: {
    action: string;
    page_url: string;
    target_origin: string;
    target: unknown;
    resolved: unknown;
    value_digest?: string;
    risk_reasons: string[];
  };
}

export interface BindingInput {
  session_id: string;
  page_url: string;
  action: string;
  target: unknown;
  resolved: unknown;
  value?: string;
}

export function computeBinding(b: BindingInput): string {
  let pagePart = b.page_url;
  try {
    const u = new URL(b.page_url);
    pagePart = u.origin + u.pathname;
  } catch {
    /* keep raw */
  }
  return sha256(
    JSON.stringify({ s: b.session_id, p: pagePart, a: b.action, t: b.target, r: b.resolved, v: b.value === undefined ? null : sha256(b.value) }),
  );
}

export class ApprovalManager extends EventEmitter {
  private items = new Map<string, ApprovalRequest>();
  constructor(private ttlMs = 10 * 60 * 1000) {
    super();
  }

  request(input: BindingInput & { task_id: string; summary: string; risk_reasons: string[] }): ApprovalRequest {
    // Reuse an identical pending request instead of spamming the operator.
    const binding = computeBinding(input);
    for (const a of this.items.values()) {
      this.expireIfNeeded(a);
      if (a.binding === binding && a.status === 'pending') return a;
    }
    let origin = '';
    try {
      origin = new URL(input.page_url).origin;
    } catch {
      /* ignore */
    }
    const req: ApprovalRequest = {
      approval_id: newId('apr'),
      session_id: input.session_id,
      task_id: input.task_id,
      status: 'pending',
      created_at: nowIso(),
      expires_at: new Date(Date.now() + this.ttlMs).toISOString(),
      binding,
      summary: input.summary,
      details: {
        action: input.action,
        page_url: input.page_url,
        target_origin: origin,
        target: input.target,
        resolved: input.resolved,
        value_digest: input.value === undefined ? undefined : sha256(input.value).slice(0, 16),
        risk_reasons: input.risk_reasons,
      },
    };
    this.items.set(req.approval_id, req);
    this.emit('requested', req);
    return req;
  }

  get(id: string): ApprovalRequest | undefined {
    const a = this.items.get(id);
    if (a) this.expireIfNeeded(a);
    return a;
  }

  list(filter: { session_id?: string; status?: ApprovalStatus } = {}): ApprovalRequest[] {
    return [...this.items.values()]
      .map((a) => (this.expireIfNeeded(a), a))
      .filter((a) => (!filter.session_id || a.session_id === filter.session_id) && (!filter.status || a.status === filter.status));
  }

  /** Operator decision. Must only be reachable from the operator channel. */
  decide(id: string, decision: 'approved' | 'rejected', by: string, note?: string): ApprovalRequest {
    const a = this.get(id);
    if (!a) throw new AbrError('APPROVAL_NOT_FOUND', 'approval not found');
    if (a.status !== 'pending') throw new AbrError('APPROVAL_INVALID', `approval is ${a.status}, not pending`);
    a.status = decision;
    a.decided_at = nowIso();
    a.decided_by = by;
    a.note = note;
    this.emit('decided', a);
    return a;
  }

  /**
   * Consume an approval for an action. Fails unless it is approved, unexpired, for this session and
   * bound to exactly this action.
   */
  consume(id: string, input: BindingInput): { ok: true } | { ok: false; reason: string; status?: ApprovalStatus } {
    const a = this.get(id);
    if (!a) return { ok: false, reason: 'unknown approval_id' };
    if (a.session_id !== input.session_id) return { ok: false, reason: 'approval belongs to another session' };
    if (a.status !== 'approved') return { ok: false, reason: `approval is ${a.status}`, status: a.status };
    if (a.binding !== computeBinding(input)) return { ok: false, reason: 'approval was granted for a different action/target/value/page' };
    a.status = 'consumed';
    this.emit('decided', a);
    return { ok: true };
  }

  expireSession(session_id: string): void {
    for (const a of this.items.values()) {
      if (a.session_id === session_id && a.status === 'pending') {
        a.status = 'expired';
      }
    }
  }

  private expireIfNeeded(a: ApprovalRequest): void {
    if ((a.status === 'pending' || a.status === 'approved') && Date.parse(a.expires_at) < Date.now()) a.status = 'expired';
  }
}
