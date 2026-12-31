import type { ServerLine } from '../app/runner.js';
import { findHandler } from '../app/routes.js';
import { parseStack, type Place, type SourceLocator } from '../app/source.js';
import type { ActionResult } from '../contracts/types.js';
import type { NetworkRecord, Session } from '../session/session.js';
import { clip, findings, json, shape, where, type Finding } from './findings.js';
import { diff, isEmpty, show, type Outline } from './outline.js';

/** Everything one action caused, written for a reader who has to decide what to do next. */
export interface StoryInput {
  title: string;
  session: Session;
  source: SourceLocator;
  result: ActionResult;
  role?: string;
  before?: Outline;
  after: Outline;
  mutations: number;
  handler?: boolean;
  pending: NetworkRecord[];
  server: ServerLine[];
  /** Print the whole page instead of the change. */
  whole?: boolean;
  maxLines?: number;
}

export interface Story {
  text: string;
  findings: Finding[];
}

const at = (p: Place): string => `${p.file}:${p.line}${p.code ? `  ${clip(p.code, 110)}` : ''}`;
const TROUBLE = /error|exception|traceback|fail|refused|denied|panic|fatal|unhandled|warn|undefined|cannot|\b5\d\d\b/i;

/** Lines of a stack trace: the one that matters is shown as "backend failed at". */
const FRAME = /^(\[[^\]]+\]\s*)?\s*(at\s|File "|\^+$|~*\^+~*$|\.\.\.|\{$|\}$|>?\s*\d* \|)|node_modules|site-packages/;

/** Hot reload talks over a socket of its own. That is not the app. */
function devSocket(session: Session, url: string): boolean {
  return /hmr|_next\/|livereload|sockjs-node|__vite/i.test(url) || session.messages.some((m) => m.url === url && /^\{"type":"connected"\}/.test(m.data));
}

/** List-like reads near the request: `d.products || []`, `data.rows.map(`. */
function listReads(code: string, line: number): string[] {
  const near = code.split('\n').slice(Math.max(0, line - 3), line + 12).join('\n');
  const out = [...near.matchAll(/\.(\w+)\)?\s*(?:\|\||\?\?|\?\.|\.(?:map|forEach|filter|length|slice|reduce|find|flatMap)\b)/g)].map((m) => m[1]);
  return [...new Set(out)].filter((n) => !/^(data|body|json|current|target|value|result|response|children|props|state)$/.test(n));
}

async function detail(f: Finding, s: StoryInput, used: Set<ServerLine>): Promise<string[]> {
  const out: string[] = [];
  if (f.error) {
    const places = await s.source.places(parseStack(f.error.stack ?? f.error.location));
    if (places.length) out.push(`at ${places.map(at).join('\n     ')}`);
  }
  const r = f.request;
  if (!r) return out;
  if (r.request_body) out.push(`sent ${clip(r.request_body, 300)}`);
  const callers = await s.source.places(r.initiator, 2);
  if (callers.length) out.push(`from ${callers.map(at).join('\n     ')}`);
  if (f.unread?.length && callers.length) {
    const code = callers.map((c) => (c.inProject ? s.source.read(c.file) : undefined));
    if (code.every((c) => c !== undefined) && !f.unread.some((k) => code.some((c) => new RegExp(`\\b${k}\\b`).test(c!)))) {
      f.level = 'problem';
      const body = json(r.response_body);
      const reads = [...new Set(callers.flatMap((c, i) => listReads(code[i]!, c.line)))].filter((k) => !(body && typeof body === 'object' && k in body));
      out.push(`${callers.map((c) => c.file).join(' and ')} never read${callers.length > 1 ? '' : 's'} "${f.unread[0]}"${reads.length ? `; the code reads "${reads.slice(0, 3).join('", "')}", which the answer does not have` : ''}`);
    }
  }
  if (!r.blocked_by_policy) {
    const handler = await findHandler(s.source, r.method, r.url, callers);
    if (handler.length) out.push(`${r.status === 404 ? 'closest route' : 'handled at'} ${handler.map(at).join('\n     or ')}`);
    else if (r.status === 404 && s.source.root) out.push(`no route for this path was found in ${s.source.root}`);
  }
  if ((r.status ?? 0) >= 500 || r.failure) {
    const lines = s.server.filter((l) => !used.has(l));
    lines.forEach((l) => used.add(l));
    const crash = await s.source.serverPlace(lines.map((l) => l.text));
    if (crash) out.push(`backend failed at ${at(crash)}`);
    const own = lines.filter((l) => !FRAME.test(l.text));
    const named = own.filter((l) => TROUBLE.test(l.text) && !/^\s{4}/.test(l.text));
    const told = (named.length ? named : own).slice(-4);
    if (told.length) out.push(`server log:\n     ${told.map((l) => clip(l.text, 200)).join('\n     ')}`);
  }
  return out;
}

export function requestLine(r: NetworkRecord): string {
  const body = json(r.response_body);
  const took = r.timing?.total_ms;
  return `#${r.n} ${where(r)} → ${r.blocked_by_policy ? 'blocked' : (r.status ?? (r.failure ? 'failed' : r.finished ? 'done' : 'no answer yet'))}${took !== undefined && took >= 500 ? ` in ${(took / 1000).toFixed(1)} s` : ''}${body !== undefined ? ` ${clip(shape(body), 160)}` : ''}`;
}

export async function story(s: StoryInput): Promise<Story> {
  const { session, result } = s;
  // The dev server's own calls (error overlay, hot reload) are not the app's.
  const requests = session.network.filter((r) => r.action_id === result.action_id && !/\/__nextjs|\/__vite|\/_next\/static|webpack-hmr|favicon\.ico/.test(r.url));
  const api = requests.filter((r) => ['xhr', 'fetch'].includes(r.resource_type) || (r.status ?? 0) >= 400 || (r.failure && !/ERR_ABORTED/.test(r.failure)) || (r.resource_type === 'document' && !s.whole));
  const console_ = session.consoleLog.filter((c) => c.action_id === result.action_id && (c.level === 'error' || c.source === 'page_error'));
  const messages = session.messages.filter((m) => m.action_id === result.action_id && !devSocket(session, m.url));
  const ev = result.events;
  const moved = !!s.before && s.before.url !== s.after.url;
  const d = s.before ? diff(s.before.lines, s.after.lines) : undefined;
  const found = findings({
    action: result.action,
    role: s.role,
    requests: api.map((r) => (r.failure || (r.status ?? 0) >= 400 ? { ...r, resource_type: ['xhr', 'fetch', 'document'].includes(r.resource_type) ? r.resource_type : 'fetch' } : r)),
    errors: console_,
    before: s.before,
    after: s.after,
    diff: d,
    mutations: s.mutations,
    handler: s.handler,
    other: moved || !!ev?.dialogs.length || !!ev?.downloads.length || !!ev?.popups.length || messages.length > 0,
  });
  // Someone else's page: which of its answers it shows is its own business.
  const list = s.whole ? found.filter((f) => f.level === 'problem' || f.unread) : found;

  const used = new Set<ServerLine>();
  const blocks: Array<{ f: Finding; lines: string[] }> = [];
  for (const f of list.slice(0, 8)) blocks.push({ f, lines: await detail(f, s, used) });
  const kept = blocks.filter((b) => b.f.level === 'problem' || !s.whole || !b.f.unread).sort((a, b) => (a.f.level === b.f.level ? 0 : a.f.level === 'problem' ? -1 : 1));

  const out: string[] = [];
  const n = kept.filter((b) => b.f.level === 'problem').length;
  out.push(`${s.title}${n ? `: ${n} problem${n > 1 ? 's' : ''}` : ''}`);
  for (const b of kept) out.push(`${b.f.level === 'problem' ? 'PROBLEM' : 'CHECK'} ${b.f.text}`, ...b.lines.map((l) => `  ${l}`));
  if (list.length > 8) out.push(`(${list.length - 8} more problems: inspect network)`);
  if (s.pending.length) out.push(`STILL WAITING for ${s.pending.map((r) => `#${r.n} ${where(r)}`).join(', ')}. Use check to wait for the outcome.`);

  for (const x of ev?.dialogs ?? []) out.push(`dialog (${x.type}): "${clip(x.message, 200)}" was ${x.handled.replace(/ \(.*/, '')}`);
  for (const x of ev?.popups ?? []) out.push(`opened tab ${x.tab_id}: ${session.redactor.url(x.url)}`);
  for (const x of ev?.downloads ?? []) out.push(`downloaded ${x.filename}${x.bytes !== undefined ? ` (${x.bytes} bytes)` : ''}${x.error ? `, failed: ${x.error}` : ''}`);

  const max = s.maxLines ?? 60;
  const cut = (lines: string[]) => (lines.length > max ? [...lines.slice(0, max), `… ${lines.length - max} more lines: look with find, or from: ${max}`] : lines);
  if (s.whole || moved) {
    // A new page: all of it, unless most of it stayed (a client-side route change).
    const same = d ? 1 - (d.added.length + d.changed.length) / Math.max(1, s.after.lines.length) : 0;
    out.push(`page ${s.after.url}${s.after.title ? ` "${s.after.title}"` : ''}`);
    if (!s.whole && same > 0.5) out.push(...cut(d!.added.map((l) => `  + ${l}`)), ...d!.changed.slice(0, 20).map((l) => `  ~ ${l}`));
    else out.push(...cut(s.after.lines.map((l) => `  ${show(l)}`)));
    if (!s.after.lines.length) out.push('  (nothing visible)');
  } else if (d && /^(fill|clear|type|select|check|uncheck)$/.test(result.action) && d.changed.length === 1 && !d.added.length && !d.removed.length && result.status === 'success') {
    // The field now holds what was put in it: the title says so already.
    if (/\((.*, )?invalid/.test(d.changed[0].split(' → ').pop()!)) out.push(`  ~ ${d.changed[0]}`);
    else if (result.action === 'select') out.push(`  ${d.changed[0].split(' → ').pop()}`);
  } else if (d && !isEmpty(d)) {
    out.push('page changed:', ...cut([...d.changed.map((l) => `  ~ ${l}`), ...d.added.map((l) => `  + ${l}`), ...d.removed.map((l) => `  - ${clip(l, 100)}`)]));
    if (d.reordered) out.push('  (same lines, new order)');
  }
  if (!s.whole && !api.length && /^(click|dblclick)$/.test(result.action) && d && !isEmpty(d) && result.status === 'success' && /button|menuitem/.test(s.role ?? '')) out.push('no request was sent');
  const good = api.filter((r) => r.resource_type !== 'document' || (r.status ?? 0) >= 400);
  if (good.length) {
    // The same call many times (polling, one per row) is one line.
    const groups = new Map<string, NetworkRecord[]>();
    for (const r of good) groups.set(`${where(r)} ${r.status}`, [...(groups.get(`${where(r)} ${r.status}`) ?? []), r]);
    const lines = [...groups.values()].map((g) => `  ${requestLine(g[0])}${g.length > 1 ? ` (× ${g.length})` : ''}`);
    out.push('requests:', ...lines.slice(0, 15));
    if (lines.length > 15) out.push(`  … ${lines.length - 15} more: inspect network`);
  }
  if (messages.length) {
    out.push('messages:', ...messages.slice(0, 6).map((m) => `  ${m.channel} ${m.direction} ${clip(m.data, 160)}`));
    if (messages.length > 6) out.push(`  … ${messages.length - 6} more: inspect messages`);
  }
  // Errors already told as a finding (a crash, a failed request) are not repeated.
  const rest = console_.filter((c) => c.source !== 'page_error' && !/Failed to load resource|CORS policy/.test(c.text));
  if (rest.length) out.push('console errors:', ...[...new Set(rest.map((c) => `  ${clip(c.text, 240)}`))].slice(0, 5));
  const log = s.server.filter((l) => !used.has(l) && !/\[vite\] \(client\)|\[browser\]/.test(l.text));
  const trouble = log.filter((l) => TROUBLE.test(l.text));
  if (trouble.length) out.push('server log:', ...trouble.slice(-6).map((l) => `  ${clip(l.text, 200)}`));
  else if (log.length) out.push(`server log: ${log.length} line${log.length > 1 ? 's' : ''}, no errors (inspect server)`);
  return { text: out.join('\n'), findings: kept.map((b) => b.f) };
}
