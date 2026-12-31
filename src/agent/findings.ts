import type { ConsoleRecord, NetworkRecord } from '../session/session.js';
import type { Diff, Outline } from './outline.js';
import { isEmpty } from './outline.js';

/**
 * What an action's evidence says is wrong. Pure functions over records, so each rule can be tested.
 * "problem" is a fact (the backend refused, the script crashed). "check" is worth a look and can be fine.
 */
export interface Finding {
  level: 'problem' | 'check';
  text: string;
  request?: NetworkRecord;
  error?: ConsoleRecord;
  /** Top-level response fields the page's code should have read. */
  unread?: string[];
}

const MUTATING = /^(POST|PUT|PATCH|DELETE)$/;

export function json(text: string | undefined): unknown {
  try {
    return text ? JSON.parse(text) : undefined;
  } catch {
    return undefined;
  }
}

const obj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
export const clip = (s: string, n: number): string => (s.length > n ? `${s.slice(0, n)}…` : s);

export function where(r: NetworkRecord): string {
  try {
    const u = new URL(r.url);
    return `${r.method} ${u.pathname}${u.search}`;
  } catch {
    return `${r.method} ${r.url}`;
  }
}

/** The shape of a JSON value: {id, items: [2 × {name, price}]}. */
export function shape(v: unknown, depth = 0): string {
  if (Array.isArray(v)) return v.length ? `[${v.length} × ${shape(v[0], depth + 1)}]` : '[]';
  if (obj(v)) {
    const keys = Object.keys(v);
    if (depth > 2) return '{…}';
    return `{${keys
      .slice(0, 12)
      .map((k) => (obj(v[k]) || Array.isArray(v[k]) ? `${k}: ${shape(v[k], depth + 1)}` : k))
      .join(', ')}${keys.length > 12 ? ', …' : ''}}`;
  }
  return v === null ? 'null' : typeof v;
}

/** What an error body says, in one line. */
export function errorText(body: string | undefined): string {
  const v = json(body);
  if (v === undefined) {
    const t = (body ?? '').replace(/<(style|script)[\s\S]*?<\/\1>/g, ' ').replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/&#39;|&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&').replace(/\s+/g, ' ').replace(/ at (async )?(\S+ \()?(file:|\/|[A-Z]:\\).*$/, '').trim();
    return clip(t, 140);
  }
  const parts: string[] = [];
  const field = (o: Record<string, unknown>): string | undefined => {
    const msg = ['message', 'msg', 'error', 'detail', 'description', 'title'].map((k) => o[k]).find((x) => typeof x === 'string') as string | undefined;
    const at = [o.field, o.path, o.loc, o.param, o.property].find((x) => x !== undefined);
    if (at === undefined) return msg;
    return `${Array.isArray(at) ? at.join('.') : String(at)}: ${msg ?? JSON.stringify(o)}`;
  };
  const visit = (x: unknown, key?: string) => {
    if (parts.length >= 5) return;
    if (typeof x === 'string') parts.push(key ? `${key}: ${x}` : x);
    else if (Array.isArray(x)) x.forEach((y) => visit(y, key));
    else if (obj(x)) {
      const f = field(x);
      if (f) parts.push(f);
      for (const k of ['errors', 'details', 'issues', 'error', 'detail', 'fieldErrors', 'message']) if (x[k] && typeof x[k] === 'object') visit(x[k]);
      // {"errors": {"email": ["is taken"]}}
      if (!f && !['errors', 'details', 'issues', 'error', 'detail', 'fieldErrors', 'message'].some((k) => k in x)) for (const [k, y] of Object.entries(x)) if (typeof y === 'string' || Array.isArray(y)) visit(y, k);
    }
  };
  visit(v);
  return clip([...new Set(parts)].join('; ') || JSON.stringify(v), 300);
}

/** An answer that says "failed" with a status that says "fine". */
export function hiddenError(r: NetworkRecord): string | undefined {
  if (!r.status || r.status >= 400) return undefined;
  const v = json(r.response_body);
  if (!obj(v)) return undefined;
  const bad =
    v.success === false || v.ok === false || (typeof v.status === 'string' && /^(error|fail(ed|ure)?)$/i.test(v.status)) || (typeof v.error === 'string' && v.error !== '') || (obj(v.error) && Object.keys(v.error).length > 0) || v.error === true || (Array.isArray(v.errors) && v.errors.length > 0);
  return bad ? errorText(r.response_body) : undefined;
}

/** Text a person could recognise from the first records of a list, for "is it on the page?". */
export function listValues(v: unknown): { key?: string; count: number; values: string[] } | undefined {
  const lists: Array<{ key?: string; rows: Record<string, unknown>[] }> = [];
  const take = (x: unknown, key?: string) => {
    if (Array.isArray(x) && x.length && obj(x[0])) lists.push({ key, rows: x as Record<string, unknown>[] });
  };
  take(v);
  if (obj(v)) for (const [k, x] of Object.entries(v)) {
    take(x, k);
    if (obj(x)) for (const [k2, y] of Object.entries(x)) take(y, `${k}.${k2}`);
  }
  // One clear list. With several, which of them belongs on the page is a guess.
  if (lists.length !== 1) return undefined;
  const values: string[] = [];
  for (const row of lists[0].rows.slice(0, 3)) {
    for (const [k, x] of Object.entries(row)) {
      // Ids, codes, addresses and dates are often not shown, or shown in another form.
      if (typeof x !== 'string' || x.length < 2 || x.length > 120 || /id$|url|uri|href|image|avatar|slug|key|token|type|status|date|time|_at$|At$/i.test(k) || /^[\d\-:.TZ+/ ]+$|^https?:/.test(x)) continue;
      values.push(x.replace(/\s+/g, ' ').trim());
    }
  }
  return values.length ? { key: lists[0].key, count: lists[0].rows.length, values } : undefined;
}

export interface Evidence {
  action: string;
  role?: string;
  requests: NetworkRecord[];
  errors: ConsoleRecord[];
  before?: Outline;
  after: Outline;
  diff?: Diff;
  mutations: number;
  /** Dialogs, downloads, new tabs, messages, a changed address: something other than page and requests. */
  other: boolean;
  /** Whether the control has a handler, when nothing followed the action. */
  handler?: boolean;
}

export function findings(e: Evidence): Finding[] {
  const out: Finding[] = [];
  const api = e.requests.filter((r) => ['xhr', 'fetch', 'document'].includes(r.resource_type));
  const quiet = !!e.diff && isEmpty(e.diff);
  const cors = e.errors.find((c) => /CORS policy|Access-Control-Allow/i.test(c.text));
  let failed = false;

  const seen = new Set<string>();
  for (const r of api) {
    if (r.blocked_by_policy) {
      out.push({ level: 'problem', text: `${where(r)} was stopped by this browser's own rules: ${r.blocked_by_policy}`, request: r });
      continue;
    }
    const id = `${where(r)} ${r.status} ${r.failure}`;
    if (r.failure && /ERR_ABORTED/.test(r.failure)) continue; // the page gave it up itself, or it became a download
    if (r.failure) {
      failed = true;
      if (seen.has(id)) continue;
      seen.add(id);
      const why = cors
        ? `the browser refused it (CORS): ${/No 'Access-Control-Allow-Origin'/.test(cors.text) ? 'the backend does not send Access-Control-Allow-Origin' : clip(cors.text.replace(/^.*?CORS policy:\s*/, ''), 160)}`
        : /CONNECTION_REFUSED/.test(r.failure)
          ? `nothing is listening at ${new URL(r.url).host}: is the backend running, and on that port?`
          : r.failure;
      out.push({ level: 'problem', text: `${where(r)} never got an answer: ${why}`, request: r });
    } else if ((r.status ?? 0) >= 400) {
      failed = true;
      if (seen.has(id)) continue;
      seen.add(id);
      const says = errorText(r.response_body);
      out.push({ level: 'problem', text: `${where(r)} → ${r.status}${says ? `. Backend says: ${says}` : ''}`, request: r });
    } else {
      const hidden = hiddenError(r);
      if (hidden) {
        failed = true;
        out.push({ level: 'problem', text: `${where(r)} → ${r.status}, but the answer inside is an error: ${hidden}`, request: r });
      }
    }
  }
  for (const c of e.errors.filter((x) => x.source === 'page_error')) out.push({ level: 'problem', text: `The page's script crashed: ${clip(c.text, 240)}`, error: c });

  if (failed && e.before && quiet) out.push({ level: 'problem', text: 'The page shows the user nothing about that failure' });

  const same = new Map<string, NetworkRecord[]>();
  for (const r of api) if (MUTATING.test(r.method) && !r.redirected_from) same.set(`${where(r)} ${r.request_body ?? ''}`, [...(same.get(`${where(r)} ${r.request_body ?? ''}`) ?? []), r]);
  for (const g of same.values()) if (g.length > 1) {
    // React's StrictMode runs effects twice in development.
    const load = e.action === 'navigate' || e.action === 'reload';
    out.push({ level: load ? 'check' : 'problem', text: `${where(g[0])} was sent ${g.length} times with the same data by one ${load ? 'page load' : e.action}`, request: g[0] });
  }

  // What a field holds is what was typed, not what the backend returned.
  const text = e.after.lines.map((l) => (/^(textbox|searchbox|spinbutton)$/.test(l.role ?? '') ? (l.name ?? '') : l.t).toLowerCase()).join('\n');
  // 20 characters: the outline cuts long texts. Whole words: "Pen" is not in "Open".
  const onPage = (v: string) => new RegExp(`(^|[^\\p{L}\\p{N}])${v.toLowerCase().slice(0, 20).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}${v.length > 20 ? '' : '($|[^\\p{L}\\p{N}])'}`, 'mu').test(text);
  const listed = new Set<string>();
  for (const r of api) {
    if (listed.has(where(r))) continue;
    listed.add(where(r));
    if (!r.status || r.status >= 300 || r.resource_type === 'document' || hiddenError(r)) continue;
    const list = listValues(json(r.response_body));
    if (!list || e.after.truncated || list.values.some(onPage)) continue;
    out.push({
      level: 'check',
      text: `${where(r)} returned ${list.count} record${list.count > 1 ? 's' : ''}${list.key ? ` in "${list.key}"` : ''} (first: ${clip(list.values[0], 40)}), but none of them is on the page`,
      request: r,
      unread: list.key ? [list.key.split('.').pop()!] : undefined,
    });
  }

  if (e.before && quiet && !e.other && /^(click|dblclick|press|check|uncheck|select)$/.test(e.action) && !/^(textbox|searchbox|combobox|spinbutton)$/.test(e.role ?? '')) {
    if (!api.length && !e.errors.length) {
      if (e.after.canvas) out.push({ level: 'check', text: 'No visible text, request or error followed. The page has a canvas: take a screenshot to see it' });
      else if (!e.mutations) {
        const what = 'no request, no change on the page, no error';
        if (e.handler) out.push({ level: 'check', text: `The ${e.role || 'element'}'s handler ran, but there was ${what}. Fine for a copy button; otherwise it does nothing` });
        else out.push({ level: 'problem', text: `Nothing happened: ${what}${e.handler === false ? `. The ${e.role || 'element'} has no click handler` : ''}` });
      }
      else out.push({ level: 'check', text: 'No request, and the visible text did not change (only attributes or styles did)' });
    } else if (!failed && !e.errors.length && api.some((r) => MUTATING.test(r.method) && (r.status ?? 0) < 300 && r.finished)) {
      out.push({ level: 'check', text: 'The backend accepted it, but the page shows no sign of that' });
    }
  }
  return out.sort((a, b) => (a.level === b.level ? 0 : a.level === 'problem' ? -1 : 1));
}
