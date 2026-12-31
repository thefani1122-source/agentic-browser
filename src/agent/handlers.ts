import type { Session, TabState } from '../session/session.js';

/**
 * Does anything in the page listen for a click on this control? Asked only after a click that did
 * nothing, to tell "not wired up" from "ran, with no visible effect" (copy to clipboard).
 * undefined: something further up listens for everything, so the answer cannot be known.
 */
export async function hasClickHandler(session: Session, tab: TabState, ref: string): Promise<boolean | undefined> {
  if (tab.refs.get(ref)?.frame_id !== 'main') return undefined;
  const cdp = await session.context.newCDPSession(tab.page).catch(() => undefined);
  if (!cdp) return undefined;
  const CLICK = /^(click|mouse(down|up)|pointer(down|up)|touch(start|end)|keydown|keyup|submit)$/;
  const chain = `(() => { const c = []; for (let n = window.__abr_registry__.refs.get(${JSON.stringify(ref)}); n; n = n.parentNode || n.host) c.push(n); return c; })()`;
  try {
    // React keeps its handlers on the elements' props and one listener per event at the root.
    const react = (await cdp.send('Runtime.evaluate', {
      returnByValue: true,
      expression: `(() => { let owned = false; for (const n of ${chain}) for (const k of Object.keys(n)) if (k.startsWith('__reactProps$')) { owned = true; if (Object.entries(n[k] || {}).some(([p, f]) => typeof f === 'function' && /^on(Click|Mouse(Down|Up)|Pointer(Down|Up)|Touch|Key|Submit)/.test(p))) return 'yes'; } return owned ? 'no' : 'other'; })()`,
    })) as { result: { value?: string } };
    if (react.result.value === 'yes') return true;
    const length = ((await cdp.send('Runtime.evaluate', { returnByValue: true, expression: `${chain}.length` })) as { result: { value?: number } }).result.value ?? 0;
    for (let i = 0; i < Math.min(length, 60); i++) {
      const node = (await cdp.send('Runtime.evaluate', { expression: `${chain}[${i}]` })) as { result: { objectId?: string } };
      if (!node.result.objectId) continue;
      const { listeners } = (await cdp.send('DOMDebugger.getEventListeners', { objectId: node.result.objectId })) as { listeners: Array<{ type: string }> };
      if (!listeners.some((l) => CLICK.test(l.type))) continue;
      if (react.result.value === 'no') return false; // the root's own listener
      // Near the control it is the control's; at the top it is delegation (jQuery, htmx, analytics).
      return i < length - 3 ? true : undefined;
    }
    return false;
  } catch {
    return undefined;
  } finally {
    await cdp.detach().catch(() => undefined);
  }
}
