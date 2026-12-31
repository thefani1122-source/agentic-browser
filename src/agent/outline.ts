import type { Session, TabState } from '../session/session.js';
import { pageFn } from '../observation/inpage.js';

/** The visible page as short lines, and what changed between two of them. */
export interface Line {
  /** Text of the line, without the ref. */
  t: string;
  ref?: string;
  role?: string;
  name?: string;
  tag?: string;
}

export interface Outline {
  url: string;
  title: string;
  lines: Line[];
  truncated: boolean;
  mutations: number;
  canvas: boolean;
}

export async function outline(session: Session, tab: TabState): Promise<Outline> {
  const page = tab.page;
  const out: Outline = { url: session.redactor.url(page.url()), title: '', lines: [], truncated: false, mutations: 0, canvas: false };
  tab.revision++;
  for (const frame of page.frames().slice(0, 12)) {
    if (frame.isDetached()) continue;
    const frameId = session.frameId(tab, frame);
    if (frame !== page.mainFrame() && !(await frame.frameElement().then((e) => e.isVisible()).catch(() => false))) continue;
    try {
      const r = (await frame.evaluate(pageFn('outline') as (a: unknown) => unknown, { base: tab.refBase, prefix: frameId === 'main' ? '' : frameId })) as {
        lines: Line[];
        nextBase: number;
        truncated: boolean;
        mutations: number;
        canvas: boolean;
      };
      tab.refBase = Math.max(tab.refBase, r.nextBase);
      if (frameId !== 'main' && r.lines.length) out.lines.push({ t: `frame ${frameId} (${session.redactor.url(frame.url())}):` });
      for (const l of r.lines) {
        l.t = session.redactor.text(l.t);
        if (l.ref) {
          l.name = session.redactor.text(l.name ?? '');
          tab.refs.set(l.ref, { frame_id: frameId, role: l.role ?? '', name: l.name, tag: l.tag ?? '', revision: tab.revision });
        }
        out.lines.push(l);
      }
      out.truncated ||= r.truncated;
      out.mutations += r.mutations;
      out.canvas ||= r.canvas;
    } catch {
      /* frame navigated away or is closed to us */
    }
  }
  out.title = session.redactor.text(await page.title().catch(() => ''));
  return out;
}

export const show = (l: Line): string => (l.ref ? `${l.t} [${l.ref}]` : l.t);

export interface Diff {
  added: string[];
  removed: string[];
  changed: string[];
  /** Same lines in another order. */
  reordered: boolean;
}

export function diff(before: Line[], after: Line[]): Diff {
  const d: Diff = { added: [], removed: [], changed: [], reordered: false };
  const old = new Map(before.filter((l) => l.ref).map((l) => [l.ref!, l]));
  const now = new Map(after.filter((l) => l.ref).map((l) => [l.ref!, l]));
  const pairs = new Set<string>();
  for (const [ref, l] of now) {
    const o = old.get(ref);
    if (!o) continue;
    pairs.add(ref);
    if (o.t !== l.t) d.changed.push(`${o.t} → ${l.t} [${ref}]`);
  }
  // A re-render gives the same control a new ref: compare what is left by its text.
  const count = new Map<string, number>();
  for (const l of before) if (!l.ref || !pairs.has(l.ref)) count.set(l.t, (count.get(l.t) ?? 0) + 1);
  for (const l of after) {
    if (l.ref && pairs.has(l.ref)) continue;
    const n = count.get(l.t) ?? 0;
    if (n) count.set(l.t, n - 1);
    else d.added.push(show(l));
  }
  for (const l of before) {
    if (l.ref && pairs.has(l.ref)) continue;
    const n = count.get(l.t) ?? 0;
    if (!n) continue;
    count.set(l.t, n - 1);
    d.removed.push(l.t);
  }
  if (!d.added.length && !d.removed.length && !d.changed.length) d.reordered = before.map((l) => l.t).join('\n') !== after.map((l) => l.t).join('\n');
  return d;
}

export const isEmpty = (d: Diff): boolean => !d.added.length && !d.removed.length && !d.changed.length && !d.reordered;

const EDITABLE = /^(textbox|searchbox|combobox|spinbutton|slider|listbox)$/;

/**
 * Find a control by what a person would call it. Exact name first, then a part of it.
 * More than one match is returned as such: the caller reports it and does not guess.
 */
export function findLines(lines: Line[], wanted: string, action: string): Line[] {
  const m = /^([a-z-]+)\s+"(.*)"$/.exec(wanted.trim());
  const role = m?.[1];
  const name = (m ? m[2] : wanted).trim().toLowerCase();
  let pool = lines.filter((l) => l.ref && (!role || l.role === role || l.t.startsWith(`${role} `)));
  if (/^(fill|clear|type|select)$/.test(action)) {
    const editable = pool.filter((l) => EDITABLE.test(l.role ?? '') || (action === 'select' && /button/.test(l.role ?? '')));
    if (editable.length) pool = editable;
  } else if (/^(check|uncheck)$/.test(action)) {
    const boxes = pool.filter((l) => /checkbox|radio|switch/.test(l.role ?? ''));
    if (boxes.length) pool = boxes;
  }
  const by = (f: (n: string) => boolean) => pool.filter((l) => f((l.name ?? '').toLowerCase()));
  for (const f of [(n: string) => n === name, (n: string) => n.startsWith(name), (n: string) => n.includes(name)]) {
    const hit = by(f);
    if (hit.length) return hit;
  }
  return [];
}
