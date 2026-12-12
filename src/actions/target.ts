import type { ElementHandle, Frame, Locator } from 'playwright';
import { AbrError, type ActionStatus, type InteractiveElement, type TargetSpec } from '../contracts/types.js';
import { pageFn } from '../observation/inpage.js';
import { registerElement } from '../observation/observe.js';
import type { Session, TabState, VisualRecord } from '../session/session.js';
import { sleep } from '../util/ids.js';

/**
 * Target resolution (spec §5.4, §6.1). Resolves a TargetSpec to exactly one live element or to a
 * validated viewport point. Ambiguity, staleness and absence are reported, never guessed.
 */
export class ResolveError extends AbrError {
  constructor(
    public status: ActionStatus,
    code: string,
    message: string,
    public candidates?: InteractiveElement[],
    hint?: string,
  ) {
    super(code, message, { hint, recoverable: true });
  }
}

export type Resolved =
  | { kind: 'element'; handle: ElementHandle; frame: Frame; frame_id: string; strategy: string; element?: InteractiveElement; warnings: string[] }
  | { kind: 'point'; x: number; y: number; screenshot: VisualRecord; strategy: string; warnings: string[] };

const SCREENSHOT_MAX_AGE_MS = 5 * 60 * 1000;

export function describeTarget(t: TargetSpec): string {
  if (t.ref) return `ref ${t.ref}`;
  if (t.role) return `${t.role}${t.name ? ` "${t.name}"` : ''}`;
  if (t.label) return `label "${t.label}"`;
  if (t.placeholder) return `placeholder "${t.placeholder}"`;
  if (t.test_id) return `test id "${t.test_id}"`;
  if (t.text) return `text "${t.text}"`;
  if (t.css) return `css ${t.css}`;
  if (t.x !== undefined) return `point (${t.x}, ${t.y}) on ${t.screenshot_id}`;
  return 'empty target';
}

function strategyCount(t: TargetSpec): number {
  return [t.ref, t.role, t.label, t.placeholder, t.test_id, t.text, t.css, t.x !== undefined ? 'xy' : undefined].filter((v) => v !== undefined && v !== '').length;
}

export function buildLocator(frame: Frame, t: TargetSpec, exact: boolean): { locator: Locator; strategy: string } {
  if (t.role) return { locator: frame.getByRole(t.role as Parameters<Frame['getByRole']>[0], t.name !== undefined ? { name: t.name, exact } : {}), strategy: t.name ? 'role+name' : 'role' };
  if (t.label) return { locator: frame.getByLabel(t.label, { exact }), strategy: 'label' };
  if (t.placeholder) return { locator: frame.getByPlaceholder(t.placeholder, { exact }), strategy: 'placeholder' };
  if (t.test_id) return { locator: frame.getByTestId(t.test_id), strategy: 'test_id' };
  if (t.text) return { locator: frame.getByText(t.text, { exact }), strategy: 'text' };
  if (t.css) return { locator: frame.locator(t.css), strategy: 'css' };
  throw new ResolveError('failed', 'INVALID_TARGET', 'Target has no usable strategy');
}

function findFrame(session: Session, tab: TabState, spec: string): Frame | undefined {
  const byId = session.frameById(tab, spec);
  if (byId) return byId;
  return tab.page.frames().find((f) => f.name() === spec || f.url().includes(spec));
}

async function visibleIndices(loc: Locator, count: number): Promise<number[]> {
  const out: number[] = [];
  for (let i = 0; i < Math.min(count, 20); i++) if (await loc.nth(i).isVisible().catch(() => false)) out.push(i);
  return out;
}

async function candidateRecords(session: Session, tab: TabState, frame: Frame, loc: Locator, indices: number[]): Promise<InteractiveElement[]> {
  const recs: InteractiveElement[] = [];
  for (const i of indices.slice(0, 8)) {
    const h = await loc.nth(i).elementHandle({ timeout: 1000 }).catch(() => null);
    if (!h) continue;
    const r = await registerElement(session, tab, frame, h);
    if (r) recs.push(r);
  }
  return recs;
}

async function resolveRef(session: Session, tab: TabState, ref: string): Promise<Resolved> {
  const rec = tab.refs.get(ref);
  if (!rec) {
    const other = [...session.tabs.values()].find((t) => t.refs.has(ref));
    throw new ResolveError(
      'stale_element_reference',
      'UNKNOWN_ELEMENT_REFERENCE',
      other ? `Element ${ref} belongs to tab ${other.id}, not the active tab ${tab.id}` : `Element ${ref} was never issued in this tab`,
      undefined,
      'Call browser_observe (mode "interactive") or browser_find for fresh element ids.',
    );
  }
  const frame = session.frameById(tab, rec.frame_id);
  if (!frame || frame.isDetached()) {
    throw new ResolveError('stale_element_reference', 'STALE_ELEMENT_REFERENCE', `Frame ${rec.frame_id} of ${ref} no longer exists`, undefined, 'Re-observe the page.');
  }
  const look = (await frame.evaluate(pageFn('lookup') as (a: unknown) => unknown, { id: ref }).catch(() => ({ status: 'missing' }))) as { status: string; role?: string; name?: string };
  if (look.status !== 'ok') {
    throw new ResolveError(
      'stale_element_reference',
      'STALE_ELEMENT_REFERENCE',
      `Element ${ref} (${rec.role} "${rec.name}") is ${look.status === 'detached' ? 'no longer attached to the page' : 'not in the current document (the page navigated or re-rendered)'}`,
      undefined,
      `Re-observe, or target it semantically: {role:"${rec.role}", name:"${rec.name}"}.`,
    );
  }
  const curName = session.redactor.text(look.name ?? '');
  if (look.role !== rec.role || curName !== rec.name) {
    throw new ResolveError(
      'stale_element_reference',
      'STALE_ELEMENT_REFERENCE',
      `Element ${ref} changed since it was observed (was ${rec.role} "${rec.name}", now ${look.role} "${curName}")`,
      undefined,
      'Re-observe before acting; the control may now do something different.',
    );
  }
  const handle = (await frame.evaluateHandle(pageFn('refElement') as (a: unknown) => unknown, { id: ref })).asElement();
  if (!handle) throw new ResolveError('stale_element_reference', 'STALE_ELEMENT_REFERENCE', `Element ${ref} disappeared`);
  return { kind: 'element', handle: handle as ElementHandle, frame, frame_id: rec.frame_id, strategy: 'element_ref', warnings: [] };
}

async function resolvePoint(session: Session, tab: TabState, t: TargetSpec): Promise<Resolved> {
  if (!t.screenshot_id) {
    throw new ResolveError('failed', 'SCREENSHOT_REQUIRED', 'Coordinate targets must name the screenshot_id they were read from', undefined, 'Take browser_screenshot (viewport) or browser_observe mode "visual" first.');
  }
  const shot = tab.screenshots.get(t.screenshot_id);
  if (!shot) {
    throw new ResolveError('stale_element_reference', 'UNKNOWN_SCREENSHOT', `Screenshot ${t.screenshot_id} is not a viewport screenshot of tab ${tab.id}`);
  }
  if (Date.now() - shot.captured_at > SCREENSHOT_MAX_AGE_MS) {
    throw new ResolveError('stale_element_reference', 'STALE_SCREENSHOT', 'Screenshot is older than 5 minutes', undefined, 'Capture a new screenshot.');
  }
  const sig = await session.layoutSignature(tab).catch(() => '');
  if (sig !== shot.layout_signature) {
    throw new ResolveError(
      'stale_element_reference',
      'STALE_SCREENSHOT',
      'The page changed since the screenshot (URL, scroll position, viewport, document size or element count differ); its coordinates may no longer point at the same thing',
      undefined,
      'Capture a new screenshot and re-derive the coordinates.',
    );
  }
  const x = t.x!;
  const y = t.y!;
  if (x < 0 || y < 0 || x >= shot.viewport_width || y >= shot.viewport_height) {
    throw new ResolveError('failed', 'POINT_OUTSIDE_VIEWPORT', `Point (${x}, ${y}) is outside the ${shot.viewport_width}x${shot.viewport_height} viewport`);
  }
  return { kind: 'point', x, y, screenshot: shot, strategy: 'screenshot_coordinates', warnings: [] };
}

export async function resolveTarget(session: Session, tab: TabState, t: TargetSpec, opts: { waitMs?: number } = {}): Promise<Resolved> {
  const n = strategyCount(t);
  if (n === 0) throw new ResolveError('failed', 'INVALID_TARGET', 'Target is empty; give one of role(+name), label, placeholder, test_id, text, ref, css, or x/y + screenshot_id');
  if (n > 1 && !(t.role && n === 1)) {
    throw new ResolveError('failed', 'INVALID_TARGET', `Target mixes strategies (${describeTarget(t)}); give exactly one`);
  }
  if (t.x !== undefined || t.y !== undefined) return resolvePoint(session, tab, t);
  if (t.ref) return resolveRef(session, tab, t.ref);

  const frames: Frame[] = t.frame ? [findFrame(session, tab, t.frame)].filter((f): f is Frame => !!f) : [tab.page.mainFrame(), ...tab.page.frames().filter((f) => f !== tab.page.mainFrame())];
  if (t.frame && frames.length === 0) throw new ResolveError('failed', 'FRAME_NOT_FOUND', `No frame matches "${t.frame}"`, undefined, 'browser_observe lists frames with their ids.');

  const deadline = Date.now() + (opts.waitMs ?? 1500);
  const warnings: string[] = [];
  for (;;) {
    const attempts = t.exact === undefined ? [true, false] : [t.exact];
    for (const exact of attempts) {
      for (const frame of frames) {
        if (frame.isDetached()) continue;
        let built;
        try {
          built = buildLocator(frame, t, exact);
        } catch (e) {
          if (e instanceof ResolveError) throw e;
          throw new ResolveError('failed', 'INVALID_TARGET', (e as Error).message);
        }
        const count = await built.locator.count().catch(() => 0);
        if (count === 0) continue;
        const strategy = `${built.strategy}${exact ? '' : ' (substring match)'}${frame !== tab.page.mainFrame() ? ` in frame ${session.frameId(tab, frame)}` : ''}`;
        if (!exact) warnings.push(`No exact match for ${describeTarget(t)}; used a case-insensitive substring match.`);
        let index: number;
        if (t.nth !== undefined) {
          if (t.nth >= count) throw new ResolveError('failed', 'TARGET_NOT_FOUND', `nth=${t.nth} but only ${count} matches`);
          index = t.nth;
          warnings.push(`Selected match ${t.nth} of ${count} by explicit nth.`);
        } else if (count === 1) {
          index = 0;
        } else {
          const vis = await visibleIndices(built.locator, count);
          if (vis.length === 1) {
            index = vis[0];
            warnings.push(`${count} elements match ${describeTarget(t)} but only one is visible; using the visible one.`);
          } else {
            const cands = await candidateRecords(session, tab, frame, built.locator, vis.length ? vis : [...Array(Math.min(count, 8)).keys()]);
            throw new ResolveError(
              'ambiguous_target',
              'AMBIGUOUS_TARGET',
              `${count} elements match ${describeTarget(t)}${vis.length > 1 ? ` (${vis.length} visible)` : ''}; refusing to guess`,
              cands,
              'Pick one by its element_id from candidates, or narrow the target (more specific name, label, frame, or nth).',
            );
          }
        }
        const handle = await built.locator.nth(index).elementHandle({ timeout: 2000 }).catch(() => null);
        if (!handle) continue;
        const element = await registerElement(session, tab, frame, handle);
        return { kind: 'element', handle, frame, frame_id: session.frameId(tab, frame), strategy, element, warnings };
      }
    }
    if (Date.now() >= deadline) break;
    await sleep(150);
  }
  throw new ResolveError('failed', 'TARGET_NOT_FOUND', `No element matches ${describeTarget(t)}`, undefined, 'Use browser_find with a description, or browser_observe mode "interactive" to list controls.');
}
