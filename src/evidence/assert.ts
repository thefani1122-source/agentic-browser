import { z } from 'zod';
import type { TargetSpec, Verdict } from '../contracts/types.js';
import { buildLocator, resolveTarget, ResolveError } from '../actions/target.js';
import { pageFn } from '../observation/inpage.js';
import type { Session, TabState } from '../session/session.js';
import { sleep, truncate } from '../util/ids.js';

/**
 * Deterministic assertions (spec §8). Each check returns PASS, FAIL or INCONCLUSIVE together with
 * what was actually observed, and is stored as an evidence item. Page-state checks poll until
 * they pass or the timeout expires (UI is eventually consistent); a FAIL reports the last state.
 */
export const TargetSchema = z
  .object({
    role: z.string().optional().describe('ARIA role, e.g. "button", "link", "textbox", "checkbox", "heading"'),
    name: z.string().optional().describe('Accessible name (used with role)'),
    exact: z.boolean().optional().describe('Exact name/text match. Default: exact first, then substring fallback with a warning'),
    label: z.string().optional(),
    placeholder: z.string().optional(),
    test_id: z.string().optional(),
    text: z.string().optional().describe('Visible text (validated for uniqueness)'),
    ref: z.string().optional().describe('element_id from a recent observation, e.g. "e12" or "f1e3"'),
    css: z.string().optional().describe('CSS selector — only when semantics are missing'),
    x: z.number().optional().describe('Viewport x in CSS pixels (needs screenshot_id)'),
    y: z.number().optional(),
    screenshot_id: z.string().optional(),
    frame: z.string().optional().describe('Frame id from an observation ("f1"), frame name, or URL substring'),
    nth: z.number().int().min(0).optional().describe('Pick the nth match explicitly (0-based)'),
  })
  .describe('Element target. Prefer role+name, then label/placeholder/test_id, then text, then ref, css, coordinates.');

const since = {
  since_action_id: z.string().optional().describe('Only consider events produced by/after this action'),
  since_seq: z.number().int().optional().describe('Only consider events after this timeline sequence number'),
};

export const CheckSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('url'), equals: z.string().optional(), contains: z.string().optional(), matches: z.string().optional().describe('JavaScript regex source') }),
  z.object({ type: z.literal('title'), equals: z.string().optional(), contains: z.string().optional() }),
  z.object({ type: z.literal('text'), text: z.string(), present: z.boolean().default(true), exact: z.boolean().optional(), frame: z.string().optional() }),
  z.object({
    type: z.literal('element'),
    target: TargetSchema,
    state: z.enum(['visible', 'hidden', 'enabled', 'disabled', 'checked', 'unchecked', 'editable', 'focused', 'attached', 'detached']).optional(),
    value_equals: z.string().optional(),
    text_contains: z.string().optional(),
    count: z.number().int().optional().describe('Exact number of matches (semantic targets only)'),
  }),
  z.object({
    type: z.literal('request'),
    url_contains: z.string().optional(),
    url_matches: z.string().optional(),
    method: z.string().optional(),
    status: z.number().int().optional(),
    status_class: z.enum(['2xx', '3xx', '4xx', '5xx', 'failed']).optional(),
    min_count: z.number().int().default(1),
    max_count: z.number().int().optional(),
    ...since,
  }),
  z.object({
    type: z.literal('no_console_errors'),
    include_page_errors: z.boolean().default(true),
    ignore_patterns: z.array(z.string()).optional(),
    ...since,
  }),
  z.object({
    type: z.literal('no_failed_requests'),
    ignore_patterns: z.array(z.string()).optional(),
    include_policy_blocks: z.boolean().default(false),
    ...since,
  }),
  z.object({
    type: z.literal('response_json'),
    url_contains: z.string(),
    path: z.string().describe('Dot path into the JSON body, e.g. "user.email" or "items.0.id"'),
    equals: z.union([z.string(), z.number(), z.boolean(), z.null()]).optional(),
    exists: z.boolean().optional(),
    ...since,
  }),
  z.object({ type: z.literal('storage'), cookie: z.string().optional(), local_storage_key: z.string().optional(), present: z.boolean().default(true) }),
  z.object({ type: z.literal('download'), filename_contains: z.string().optional(), min_bytes: z.number().int().optional(), ...since }),
  z.object({ type: z.literal('no_horizontal_overflow') }),
]);

export type Check = z.infer<typeof CheckSchema>;

export interface CheckResult {
  check: Check;
  status: Verdict;
  observed: unknown;
  message: string;
  evidence_id?: string;
}

function sinceSeq(session: Session, c: { since_action_id?: string; since_seq?: number }): number {
  if (c.since_seq !== undefined) return c.since_seq;
  if (c.since_action_id) {
    const ev = session.timeline.all().find((e) => e.type === 'action_started' && e.action_id === c.since_action_id);
    if (ev) return ev.seq - 1;
  }
  return 0;
}

function jsonPath(obj: unknown, path: string): { found: boolean; value: unknown } {
  let cur: unknown = obj;
  for (const part of path.split('.').filter(Boolean)) {
    if (cur && typeof cur === 'object' && part in (cur as Record<string, unknown>)) cur = (cur as Record<string, unknown>)[part];
    else return { found: false, value: undefined };
  }
  return { found: true, value: cur };
}

async function evalOnce(session: Session, tab: TabState, c: Check): Promise<{ pass: boolean | null; observed: unknown; message: string }> {
  const page = tab.page;
  switch (c.type) {
    case 'url': {
      const url = page.url();
      const pass = (c.equals === undefined || url === c.equals) && (c.contains === undefined || url.includes(c.contains)) && (c.matches === undefined || new RegExp(c.matches).test(url));
      return { pass, observed: session.redactor.url(url), message: pass ? 'URL matches' : 'URL does not match' };
    }
    case 'title': {
      const title = await page.title();
      const pass = (c.equals === undefined || title === c.equals) && (c.contains === undefined || title.includes(c.contains));
      return { pass, observed: title, message: pass ? 'title matches' : 'title does not match' };
    }
    case 'text': {
      // Without an explicit frame, search the main frame and every reachable child frame: an
      // outcome rendered inside an iframe is still an outcome of the action.
      let frames = page.frames();
      if (c.frame) {
        const f = frames.find((fr) => session.frameId(tab, fr) === c.frame || fr.name() === c.frame || fr.url().includes(c.frame!));
        if (!f) return { pass: null, observed: null, message: `frame ${c.frame} not found` };
        frames = [f];
      }
      let count = 0;
      let visible = 0;
      const where: string[] = [];
      for (const frame of frames) {
        if (frame.isDetached()) continue;
        try {
          const loc = frame.getByText(c.text, { exact: !!c.exact });
          const n = await loc.count();
          count += n;
          let v = 0;
          for (let i = 0; i < Math.min(n, 10); i++) if (await loc.nth(i).isVisible()) v++;
          visible += v;
          if (v) where.push(frame === page.mainFrame() ? 'main' : session.frameId(tab, frame));
        } catch {
          /* cross-origin or navigating frame: skip */
        }
      }
      const pass = c.present ? visible > 0 : visible === 0;
      return { pass, observed: { matches: count, visible_matches: visible, frames: where }, message: `${visible} visible match(es) for text${where.length ? ` in ${where.join(', ')}` : ''}` };
    }
    case 'element': {
      if (c.count !== undefined) {
        if (c.target.ref || c.target.x !== undefined) return { pass: null, observed: null, message: 'count needs a semantic target' };
        const frame = page.mainFrame();
        const loc = buildLocator(frame, c.target as TargetSpec, c.target.exact ?? true).locator;
        const n = await loc.count();
        if (n !== c.count) return { pass: false, observed: { count: n }, message: `expected ${c.count} matches, found ${n}` };
        if (!c.state && !c.text_contains && !c.value_equals) return { pass: true, observed: { count: n }, message: 'count matches' };
      }
      let resolved;
      try {
        resolved = await resolveTarget(session, tab, c.target as TargetSpec, { waitMs: 0 });
      } catch (e) {
        if (e instanceof ResolveError && e.code === 'TARGET_NOT_FOUND') {
          if (c.state === 'hidden' || c.state === 'detached') return { pass: true, observed: { present: false }, message: 'element not present' };
          return { pass: false, observed: { present: false }, message: 'element not found' };
        }
        if (e instanceof ResolveError && e.status === 'stale_element_reference' && c.state === 'detached') return { pass: true, observed: { present: false }, message: 'reference is stale/detached' };
        return { pass: null, observed: { error: (e as Error).message }, message: (e as Error).message };
      }
      if (resolved.kind !== 'element') return { pass: null, observed: null, message: 'element checks need an element target' };
      const h = resolved.handle;
      const facts = {
        visible: await h.isVisible(),
        enabled: await h.isEnabled().catch(() => false),
        checked: await h.isChecked().catch(() => undefined),
        editable: await h.isEditable().catch(() => false),
        focused: await h.evaluate(new Function('el', 'return el === (el.getRootNode().activeElement || document.activeElement)') as (el: unknown) => boolean),
        text: truncate(((await h.textContent()) ?? '').replace(/\s+/g, ' ').trim(), 300),
        value: await h.inputValue().catch(() => undefined),
      };
      const observed = { ...facts, value: facts.value !== undefined && (await h.getAttribute('type')) === 'password' ? '[REDACTED]' : facts.value };
      let pass = true;
      const reasons: string[] = [];
      switch (c.state) {
        case 'visible': pass &&= facts.visible; break;
        case 'hidden': pass &&= !facts.visible; break;
        case 'enabled': pass &&= facts.enabled; break;
        case 'disabled': pass &&= !facts.enabled; break;
        case 'checked': pass &&= facts.checked === true; break;
        case 'unchecked': pass &&= facts.checked === false; break;
        case 'editable': pass &&= facts.editable; break;
        case 'focused': pass &&= facts.focused; break;
        case 'attached': break;
        case 'detached': pass = false; reasons.push('element is still attached'); break;
      }
      if (c.state && !pass && !reasons.length) reasons.push(`state is not ${c.state}`);
      if (c.text_contains !== undefined && !facts.text.includes(c.text_contains)) { pass = false; reasons.push('text does not contain expected substring'); }
      if (c.value_equals !== undefined && facts.value !== c.value_equals) { pass = false; reasons.push('value differs'); }
      return { pass, observed: session.redactor.json(observed), message: pass ? 'element matches' : reasons.join('; ') };
    }
    case 'request': {
      const s = sinceSeq(session, c);
      const re = c.url_matches ? new RegExp(c.url_matches) : undefined;
      const matches = session.network.filter((r) => {
        if (r.seq < s) return false;
        if (c.url_contains && !r.url.includes(c.url_contains)) return false;
        if (re && !re.test(r.url)) return false;
        if (c.method && r.method.toUpperCase() !== c.method.toUpperCase()) return false;
        if (c.status !== undefined && r.status !== c.status) return false;
        if (c.status_class) {
          if (c.status_class === 'failed') return !!r.failure;
          const cls = r.status ? `${Math.floor(r.status / 100)}xx` : 'none';
          if (cls !== c.status_class) return false;
        }
        return r.finished;
      });
      const pass = matches.length >= c.min_count && (c.max_count === undefined || matches.length <= c.max_count);
      return { pass, observed: { count: matches.length, requests: matches.slice(-5).map((r) => ({ request_id: r.request_id, method: r.method, url: r.url, status: r.status, failure: r.failure })) }, message: `${matches.length} matching request(s)` };
    }
    case 'no_console_errors': {
      const s = sinceSeq(session, c);
      const ignore = (c.ignore_patterns ?? []).map((p) => new RegExp(p));
      const errs = session.consoleLog.filter(
        (r) => r.seq >= s && r.level === 'error' && (c.include_page_errors || r.source !== 'page_error') && !ignore.some((re) => re.test(r.text)),
      );
      return { pass: errs.length === 0, observed: { errors: errs.slice(-5).map((e) => ({ source: e.source, text: e.text })), count: errs.length }, message: `${errs.length} console/page error(s)` };
    }
    case 'no_failed_requests': {
      const s = sinceSeq(session, c);
      const ignore = (c.ignore_patterns ?? []).map((p) => new RegExp(p));
      const bad = session.network.filter(
        (r) => r.seq >= s && r.finished && (r.failure || (r.status ?? 0) >= 400) && (c.include_policy_blocks || !r.blocked_by_policy) && !ignore.some((re) => re.test(r.url)),
      );
      return { pass: bad.length === 0, observed: { count: bad.length, failed: bad.slice(-5).map((r) => ({ request_id: r.request_id, url: r.url, status: r.status, failure: r.failure })) }, message: `${bad.length} failed request(s)` };
    }
    case 'response_json': {
      const s = sinceSeq(session, c);
      const rec = [...session.network].reverse().find((r) => r.seq >= s && r.url.includes(c.url_contains) && r.finished && r.response_body !== undefined);
      if (!rec) return { pass: null, observed: null, message: 'no captured response body for that URL (only xhr/fetch text bodies are captured)' };
      let body: unknown;
      try {
        body = JSON.parse(rec.response_body!);
      } catch {
        return { pass: false, observed: { body: truncate(rec.response_body, 200) }, message: 'response is not JSON' };
      }
      const { found, value } = jsonPath(body, c.path);
      let pass = true;
      if (c.exists !== undefined) pass &&= found === c.exists;
      if (c.equals !== undefined) pass &&= found && value === c.equals;
      return { pass, observed: { request_id: rec.request_id, found, value }, message: pass ? 'JSON value matches' : 'JSON value does not match' };
    }
    case 'storage': {
      let present = true;
      const obs: Record<string, unknown> = {};
      if (c.cookie) {
        const cookies = await session.context.cookies(page.url());
        obs.cookie_present = cookies.some((k) => k.name === c.cookie);
        present &&= obs.cookie_present as boolean;
      }
      if (c.local_storage_key) {
        const st = (await page.evaluate(pageFn('storage') as () => unknown)) as { local: Array<{ key: string }> };
        obs.local_storage_key_present = st.local.some((x) => x.key === c.local_storage_key);
        present &&= obs.local_storage_key_present as boolean;
      }
      const pass = c.present ? present : !present;
      return { pass, observed: obs, message: pass ? 'storage matches' : 'storage does not match' };
    }
    case 'download': {
      const s = sinceSeq(session, c);
      const dls = session.timeline.since(s, (e) => e.type === 'download' && !e.data.error);
      const ok = dls.filter((e) => (!c.filename_contains || String(e.data.filename).includes(c.filename_contains)) && (!c.min_bytes || Number(e.data.bytes) >= c.min_bytes));
      return { pass: ok.length > 0, observed: { downloads: ok.map((e) => e.data) }, message: `${ok.length} matching download(s)` };
    }
    case 'no_horizontal_overflow': {
      const st = (await session.pageState(tab)) as { horizontal_overflow: boolean; document_size: unknown; viewport: unknown };
      return { pass: !st.horizontal_overflow, observed: { document_size: st.document_size, viewport: st.viewport }, message: st.horizontal_overflow ? 'page is wider than the viewport' : 'no horizontal overflow' };
    }
  }
}

export async function runChecks(session: Session, tab: TabState, checks: Check[], opts: { timeout_ms?: number; action_id?: string } = {}): Promise<CheckResult[]> {
  const timeout = opts.timeout_ms ?? 3000;
  const results: CheckResult[] = [];
  for (const c of checks) {
    const deadline = Date.now() + timeout;
    let last: { pass: boolean | null; observed: unknown; message: string };
    for (;;) {
      try {
        last = await evalOnce(session, tab, c);
      } catch (e) {
        last = { pass: null, observed: { error: (e as Error).message.split('\n')[0] }, message: `check could not be evaluated: ${(e as Error).message.split('\n')[0]}` };
      }
      // Stop waiting as soon as the session stops being usable (cancelled, closed, crashed).
      if (last.pass === true || Date.now() >= deadline || !['active', 'paused'].includes(session.state)) break;
      await sleep(150);
    }
    const status: Verdict = last.pass === true ? 'PASS' : last.pass === false ? 'FAIL' : 'INCONCLUSIVE';
    const ev = session.addEvidence({
      source: 'assertion',
      kind: c.type,
      action_id: opts.action_id,
      tab_id: tab.id,
      url: session.redactor.url(tab.page.url()),
      assertion: { status, check: c, observed: last.observed },
      summary: `${status}: ${c.type} — ${last.message}`,
    });
    results.push({ check: c, status, observed: last.observed, message: last.message, evidence_id: ev.evidence_id });
  }
  return results;
}

export function overallVerdict(results: CheckResult[]): Verdict {
  if (results.length === 0) return 'NOT TESTED';
  if (results.some((r) => r.status === 'FAIL')) return 'FAIL';
  if (results.every((r) => r.status === 'PASS')) return 'PASS';
  return 'INCONCLUSIVE';
}
