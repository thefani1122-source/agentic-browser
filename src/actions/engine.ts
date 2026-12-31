import { existsSync, realpathSync, statSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import type { ElementHandle, Page } from 'playwright';
import { AbrError, SCHEMA_VERSION, type ActionResult, type ActionStatus, type CorrelatedEvents, type TargetSpec } from '../contracts/types.js';
import { runChecks, overallVerdict, type Check } from '../evidence/assert.js';
import { elementFn } from '../observation/inpage.js';
import { isLoopbackUrl } from '../policy/origin.js';
import { classifyRisk, isRetrySafe } from '../policy/risk.js';
import type { RiskClass } from '../policy/policy.js';
import type { ActionGuard, Session, TabState } from '../session/session.js';
import type { BindingInput } from '../policy/approvals.js';
import { nowIso, shortId, sleep, truncate } from '../util/ids.js';
import { describeTarget, resolveTarget, ResolveError, type Resolved } from './target.js';

/**
 * Action engine ("hands", spec §4.3 H, §6). Every action: validate session/tab/origin/policy →
 * resolve a unique target → classify side-effect risk (approval gate) → check preconditions →
 * execute through Playwright (actionability checks stay on) → settle → verify postcondition →
 * return correlated browser events and evidence. Statuses are never collapsed into success.
 */
export const ACTIONS = [
  'click',
  'dblclick',
  'hover',
  'fill',
  'clear',
  'type',
  'press',
  'select',
  'check',
  'uncheck',
  'scroll',
  'drag',
  'upload',
  'focus',
  'blur',
  'handle_dialog',
] as const;
export type ActionName = (typeof ACTIONS)[number];

export interface ActInput {
  action: ActionName;
  target?: TargetSpec;
  to?: TargetSpec;
  value?: string;
  values?: string[];
  key?: string;
  files?: string[];
  delta_x?: number;
  delta_y?: number;
  button?: 'left' | 'right' | 'middle';
  modifiers?: Array<'Alt' | 'Control' | 'Meta' | 'Shift'>;
  force?: boolean;
  force_reason?: string;
  accept?: boolean;
  prompt_text?: string;
  tab_id?: string;
  expect?: Check[];
  expect_timeout_ms?: number;
  settle_ms?: number;
  screenshot_after?: boolean;
  approval_id?: string;
  declared_risk?: RiskClass;
  timeout_ms?: number;
  type_delay_ms?: number;
  sensitive?: boolean;
  /** Replaces the default wait after the action (used by the agent tools). */
  settle?: (action_id: string) => Promise<void>;
}

const EMPTY_EVENTS = (): CorrelatedEvents => ({ navigations: [], requests: [], console_errors: [], page_errors: [], dialogs: [], popups: [], downloads: [], policy_blocks: [] });

export function correlate(session: Session, fromSeq: number, actionId: string): CorrelatedEvents {
  const ev = EMPTY_EVENTS();
  for (const e of session.timeline.since(fromSeq)) {
    const d = e.data as Record<string, unknown>;
    switch (e.type) {
      case 'navigation':
        ev.navigations.push({ url: String(d.url), tab_id: e.tab_id ?? '' });
        break;
      case 'page_error':
        ev.page_errors.push({ message: truncate(String(d.message), 300), tab_id: e.tab_id ?? '' });
        break;
      case 'console_error':
        ev.console_errors.push({ text: truncate(String(d.text), 300), tab_id: e.tab_id ?? '' });
        break;
      case 'dialog':
        ev.dialogs.push({ type: String(d.type), message: String(d.message), handled: `${d.handled} (${d.by})` });
        break;
      case 'popup_opened':
        ev.popups.push({ tab_id: e.tab_id ?? '', url: String(d.url) });
        break;
      case 'download':
        ev.downloads.push({ artifact_id: d.artifact_id as string | undefined, filename: String(d.filename), bytes: d.bytes as number | undefined, error: d.error as string | undefined });
        break;
      case 'policy_block':
      case 'policy_violation':
        ev.policy_blocks.push({ url: String(d.url ?? ''), reason: String(d.reason) });
        break;
    }
  }
  const reqs = session.network.filter((r) => r.action_id === actionId || (r.seq >= fromSeq && !r.action_id));
  const interesting = reqs.filter((r) => ['document', 'xhr', 'fetch', 'websocket', 'eventsource'].includes(r.resource_type) || r.failure || (r.status ?? 0) >= 400);
  ev.requests = interesting.slice(0, 25).map((r) => ({ request_id: r.request_id, method: r.method, url: r.url, status: r.status, failure: r.failure, resource_type: r.resource_type }));
  return ev;
}

/** Policy-class errors raised inside the pipeline keep their policy status (same mapping as the service). */
function abrStatus(code: string): ActionStatus {
  if (['BLOCKED_BY_POLICY', 'PERMISSION_LEVEL', 'SESSION_PAUSED', 'ORIGIN_NOT_ALLOWED', 'PATH_OUTSIDE_SANDBOX', 'ACTION_BUDGET_EXCEEDED', 'SENSITIVE_DATA_NOT_ALLOWED', 'FILE_TOO_LARGE'].includes(code)) return 'blocked_by_policy';
  if (['UNSUPPORTED', 'UNSUPPORTED_ENGINE', 'CDP_METHOD_NOT_ALLOWED'].includes(code)) return 'unsupported';
  return 'failed';
}

function classifyError(e: unknown, session: Session): { status: ActionStatus; code: string; message: string; hint?: string } {
  const msg = (e as Error)?.message ?? String(e);
  const first = msg.split('\n')[0];
  if (session.state === 'cancelled') return { status: 'failed', code: 'SESSION_CANCELLED', message: 'The session was cancelled while the action ran' };
  if (session.state === 'crashed' || /Target page, context or browser has been closed|Browser has been closed|browser has disconnected/i.test(msg)) {
    return { status: 'failed', code: 'BROWSER_DISCONNECTED', message: first, hint: 'Call browser_session_recover; re-observe before continuing.' };
  }
  if (/intercepts pointer events/i.test(msg)) {
    const m = msg.match(/<([^>]{1,120})> (?:from <[^>]*> subtree )?intercepts pointer events/);
    return { status: 'failed', code: 'ELEMENT_OBSCURED', message: `Another element covers the target${m ? `: <${m[1]}>` : ''}`, hint: 'Close the overlay/modal first, or scroll; do not force-click unless you have a reason.' };
  }
  if (/element is not stable/i.test(msg)) return { status: 'failed', code: 'ELEMENT_NOT_STABLE', message: 'Target kept moving (animation) and never became stable', hint: 'Wait for the animation to finish or use a visual action tied to a fresh screenshot.' };
  if (/element is not visible/i.test(msg)) return { status: 'failed', code: 'ELEMENT_NOT_VISIBLE', message: 'Target is not visible' };
  if (/element is not enabled|element is disabled|disabled/i.test(msg) && /Timeout/i.test(msg)) return { status: 'failed', code: 'ELEMENT_DISABLED', message: 'Target is disabled' };
  if (/not editable|readonly/i.test(msg)) return { status: 'failed', code: 'ELEMENT_NOT_EDITABLE', message: 'Target is not editable' };
  if (/detached from (the )?DOM|Element is not attached/i.test(msg)) return { status: 'stale_element_reference', code: 'STALE_ELEMENT_REFERENCE', message: 'Target was removed from the page during the action', hint: 'Re-observe.' };
  if (/Timeout \d+ms exceeded|timed out/i.test(msg)) return { status: 'timed_out', code: 'ACTION_TIMEOUT', message: first, hint: 'Outcome is uncertain: re-observe and check whether the effect already happened before retrying.' };
  if (/did not find some options|not a <select>/i.test(msg)) return { status: 'failed', code: 'OPTION_NOT_FOUND', message: first };
  return { status: 'failed', code: 'ACTION_FAILED', message: first };
}

function uploadPaths(session: Session, files: string[]): string[] {
  const base = realpathSync(session.dirs.uploads);
  return files.map((f) => {
    const p = resolve(base, f);
    if (!p.startsWith(base + sep)) throw new AbrError('PATH_OUTSIDE_SANDBOX', `Upload file "${f}" is outside the task upload directory`);
    if (!existsSync(p)) throw new AbrError('FILE_NOT_FOUND', `Upload file "${f}" not found; stage it first with browser_files {op:"stage"}`);
    const real = realpathSync(p);
    if (!real.startsWith(base + sep)) throw new AbrError('PATH_OUTSIDE_SANDBOX', `Upload file "${f}" resolves outside the upload directory`);
    if (statSync(real).size > session.policy.config.max_upload_bytes) throw new AbrError('FILE_TOO_LARGE', `Upload file "${f}" exceeds max_upload_bytes`);
    return real;
  });
}

async function elementFacts(h: ElementHandle): Promise<Record<string, unknown>> {
  return (await h.evaluate(elementFn('facts') as (el: unknown, a: unknown) => unknown, {}).catch(() => ({}))) as Record<string, unknown>;
}

async function waitState(h: ElementHandle, state: 'visible' | 'enabled' | 'editable', ms: number): Promise<boolean> {
  try {
    await h.waitForElementState(state, { timeout: ms });
    return true;
  } catch {
    return false;
  }
}

/** A select built from divs: open it, then click the option with this text. */
async function pickFromList(page: Page, h: ElementHandle, value: string, timeout: number): Promise<string> {
  await h.click({ timeout });
  const frame = (await h.ownerFrame()) ?? page.mainFrame();
  const exact = new RegExp(`^\\s*${value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*$`, 'i');
  const lists = ['option', 'menuitemradio', 'menuitem', 'treeitem'] as const;
  const end = Date.now() + Math.min(timeout, 3000);
  for (;;) {
    for (const role of lists) {
      for (const name of [exact, value]) {
        const found = frame.getByRole(role, { name }).filter({ visible: true });
        if ((await found.count()) > 0) {
          await found.first().click({ timeout: 2000 });
          return value;
        }
      }
    }
    if (Date.now() > end) break;
    await sleep(100);
  }
  const offered = await frame.getByRole('option').filter({ visible: true }).allInnerTexts().catch(() => []);
  throw new AbrError('OPTION_NOT_FOUND', `Opened the control, but no option "${value}" appeared`, { hint: offered.length ? `Offered: ${offered.slice(0, 15).map((o) => o.trim()).join(', ')}` : 'It shows no elements with the role option; click it, look, and click the entry.' });
}

/**
 * The action's behaviour needed more than its label suggested: it tried to write to a non-test
 * origin, or opened a confirm dialog whose text is riskier than the action. Those requests were
 * aborted (or the dialog declined) before anything reached the server. Below
 * "external_side_effects" that is final; at that level a human approval bound to this exact action
 * is requested, and repeating the call with approval_id lets the writes and the dialog through.
 */
function behaviourVerdict(
  session: Session,
  input: ActInput,
  labelReasons: string[],
  guard: ActionGuard,
  binding: BindingInput,
  summary: () => string,
  result: ActionResult,
  tabId: string,
): { status: ActionStatus; error: { code: string; message: string; hint?: string; recoverable?: boolean } } | undefined {
  const parts: string[] = [];
  if (guard.held.length) {
    const list = guard.held.slice(0, 5).map((w) => `${w.method} ${w.url}`).join(', ');
    parts.push(`it sent ${guard.held.length} write request(s) to non-test origins (${list}${guard.held.length > 5 ? ', …' : ''})`);
  }
  if (guard.refusedDialog) parts.push(`it opened a confirmation dialog classified "${guard.refusedDialog.risk}": "${guard.refusedDialog.message}"`);
  result.risk = 'external';
  result.retry_safe = false;
  (result as ActionResult & { blocked_writes?: unknown }).blocked_writes = guard.held;
  result.warnings.push('The input was performed in the page, but the requests listed were aborted in the browser before reaching any server' + (guard.refusedDialog ? ' and the dialog was declined' : '') + '. Page state may reflect the attempt; re-observe before retrying.');
  const why = parts.join('; ');
  if (!session.policy.allows('external')) {
    return {
      status: 'blocked_by_policy',
      error: {
        code: 'WRITE_BLOCKED',
        message: `The action's behaviour is an external side effect: ${why}. Session level "${session.policy.config.level}" does not allow it.`,
        hint: 'Writes to origins outside the operator test origins need permission_level "external_side_effects" and a human approval.',
        recoverable: false,
      },
    };
  }
  const reasons = [...(guard.held.length ? guard.held.map((w) => w.reason) : []), ...(guard.refusedDialog?.reasons ?? []), ...labelReasons];
  const a = session.approvals.request({ ...binding, task_id: session.taskId, summary: `${summary()}: ${why}`.slice(0, 600), risk_reasons: reasons.slice(0, 12) });
  session.timeline.append('approval_requested', { approval_id: a.approval_id, summary: a.summary, trigger: 'behaviour' }, { tab_id: tabId, action_id: guard.action_id });
  result.approval = { approval_id: a.approval_id, status: a.status, summary: a.summary };
  return {
    status: 'needs_approval',
    error: {
      code: 'APPROVAL_REQUIRED',
      message: `This action turned out to be an external side effect: ${why}. Nothing reached the server. A human must approve it.`,
      hint: 'Ask the operator to approve it, then repeat the same call (same page, target and value) with approval_id.',
    },
  };
}

export async function act(session: Session, input: ActInput): Promise<ActionResult> {
  return session.exclusive(() => actInner(session, input));
}

async function actInner(session: Session, input: ActInput): Promise<ActionResult> {
  const started = Date.now();
  const action_id = shortId('act');
  const warnings: string[] = [];
  const result: ActionResult = {
    schema_version: SCHEMA_VERSION,
    status: 'failed',
    action_id,
    session_id: session.id,
    action: input.action,
    target: input.target,
    executed_at: nowIso(),
    duration_ms: 0,
    retry_safe: false,
    evidence_refs: [],
    warnings,
  };
  const finish = (status: ActionStatus, error?: { code: string; message: string; hint?: string; recoverable?: boolean }) => {
    result.status = status;
    if (error) result.error = { recoverable: true, ...error };
    result.duration_ms = Date.now() - started;
    session.timeline.append('action_finished', { action: input.action, status, error: error?.code, target: input.target ? describeTarget(input.target) : undefined }, { tab_id: result.tab_id, action_id });
    return result;
  };

  try {
    session.ensureUsable('act');
  } catch (e) {
    const err = e as AbrError;
    return finish(err.code === 'SESSION_PAUSED' || err.code === 'ACTION_BUDGET_EXCEEDED' ? 'blocked_by_policy' : 'failed', err.toInfo ? err.toInfo() : { code: 'FAILED', message: String(e) });
  }

  let tab: TabState;
  try {
    tab = session.getTab(input.tab_id);
  } catch (e) {
    return finish('failed', (e as AbrError).toInfo());
  }
  result.tab_id = tab.id;
  const page: Page = tab.page;
  if (tab.crashed) return finish('failed', { code: 'TAB_CRASHED', message: 'This tab crashed', hint: 'Call browser_session_recover.' });

  // The page itself must be on an allowed origin (it may have been left on about:blank by policy).
  const pageDecision = session.policy.origin.checkSync(page.url(), 'navigation');
  if (pageDecision && !pageDecision.allowed) return finish('blocked_by_policy', { code: 'ORIGIN_NOT_ALLOWED', message: `Current page is not on an allowed origin: ${pageDecision.reason}` });

  // Dialog arming: applies to the next dialog in this tab.
  if (input.action === 'handle_dialog') {
    if (!session.policy.allows('interaction')) return finish('blocked_by_policy', { code: 'PERMISSION_LEVEL', message: 'handle_dialog needs permission level "interact"' });
    tab.armedDialog = { accept: input.accept ?? true, prompt_text: input.prompt_text };
    result.retry_safe = true;
    session.timeline.append('dialog_armed', { accept: tab.armedDialog.accept }, { tab_id: tab.id, action_id });
    warnings.push('Armed: the next dialog in this tab will be handled this way. Now perform the action that opens it.');
    return finish('success');
  }

  // ---- resolve target
  let resolved: Resolved | undefined;
  const needsTarget = !['press', 'scroll'].includes(input.action) || !!input.target;
  if (needsTarget) {
    if (!input.target) return finish('failed', { code: 'INVALID_INPUT', message: `${input.action} needs a target` });
    try {
      resolved = await resolveTarget(session, tab, input.target, { waitMs: Math.min(input.timeout_ms ?? 1500, 5000) });
    } catch (e) {
      if (e instanceof ResolveError) {
        result.candidates = e.candidates;
        return finish(e.status, { code: e.code, message: e.message, hint: e.extra.hint });
      }
      return finish('failed', { code: 'RESOLVE_FAILED', message: (e as Error).message.split('\n')[0] });
    }
    warnings.push(...resolved.warnings);
  }

  // ---- facts for risk + preconditions
  let facts: Record<string, unknown> = {};
  if (resolved?.kind === 'element') {
    facts = await elementFacts(resolved.handle);
    result.resolved_target = { role: facts.role as string, name: session.redactor.text(String(facts.name ?? '')), tag: facts.tag as string, element_id: resolved.element?.element_id, strategy: resolved.strategy, frame_id: resolved.frame_id };
  } else if (resolved?.kind === 'point') {
    const hit = (await page.evaluate(new Function('a', `var h=document.elementFromPoint(a.x,a.y);if(!h)return null;var n=(h.getAttribute('aria-label')||h.innerText||h.getAttribute('title')||'').replace(/\\s+/g,' ').trim().slice(0,80);return {tag:h.tagName.toLowerCase(),role:h.getAttribute('role')||'',name:n,type:h.getAttribute('type')||''};`) as (a: unknown) => unknown, { x: resolved.x, y: resolved.y }).catch(() => null)) as Record<string, unknown> | null;
    facts = hit ?? {};
    result.resolved_target = { tag: facts.tag as string, role: (facts.role as string) || undefined, name: session.redactor.text(String(facts.name ?? '')), strategy: resolved.strategy };
  } else if (input.action === 'press') {
    // Keyboard to the focused element: inspect it (Enter in a form submits it).
    const fh = (await page.evaluateHandle(new Function('return document.activeElement') as () => unknown)).asElement();
    if (fh) facts = await elementFacts(fh as ElementHandle);
  }

  // ---- risk / policy / approval
  const labels = [String(facts.name ?? ''), String(facts.text ?? ''), input.target?.name ?? '', input.target?.text ?? ''];
  const pressSubmits = input.action === 'press' && /^(Enter|NumpadEnter)$/i.test(input.key ?? '');
  const riskInput = {
    action: resolved?.kind === 'point' ? (input.action === 'hover' ? 'mouse_move' : 'mouse_click') : input.action === 'press' && !pressSubmits ? 'type' : input.action,
    labels,
    element: {
      tag: facts.tag as string,
      role: facts.role as string,
      type: facts.type as string,
      inForm: !!facts.inForm,
      formSubmitLabels: (facts.formSubmitLabels as string[]) ?? [],
      href: facts.href as string,
      formMethod: facts.formMethod as string | undefined,
      formAction: facts.formAction as string | undefined,
      formCrossOrigin: !!facts.formCrossOrigin,
      formHasPassword: !!facts.formHasPassword,
      context: (facts.context as string[]) ?? [],
      linkTarget: facts.linkTarget as string | undefined,
      download: !!facts.download,
    },
    side_effect_policy: session.policy.config.side_effect_policy,
    declared: input.declared_risk,
  };
  const risk = classifyRisk(riskInput);
  // An app under development on this machine: "Send" and "Pay" are what is being tested.
  if (risk.risk === 'external' && session.policy.config.allow_loopback && isLoopbackUrl(page.url())) risk.risk = 'mutation';
  result.risk = risk.risk;
  result.retry_safe = isRetrySafe(input.action, risk.risk);
  if (!session.policy.allows(risk.risk)) {
    return finish('blocked_by_policy', {
      code: 'PERMISSION_LEVEL',
      message: `Action classified as "${risk.risk}" (${risk.reasons.join('; ')}) but the session level is "${session.policy.config.level}"`,
      hint: risk.risk === 'external' ? 'External side effects need a session created with permission_level "external_side_effects" and a human approval per action.' : 'Create a session with a higher permission_level if the operator allows it.',
      recoverable: false,
    });
  }
  const binding = {
    session_id: session.id,
    page_url: page.url(),
    action: input.action,
    target: input.target ?? null,
    resolved: { role: facts.role ?? null, name: facts.name ?? null, tag: facts.tag ?? null },
    value: input.value ?? input.values?.join('\u0000') ?? input.key,
  };
  const approvalSummary = () => `${input.action} ${facts.role ?? facts.tag ?? 'element'} "${truncate(String(facts.name ?? ''), 60)}" on ${new URL(page.url()).origin}${input.value ? ' (with a value)' : ''}`;
  let approved = false;
  // An approval_id is honoured (and consumed) whatever the label classification said: approvals are
  // also created after the fact, when the action's behaviour (a write, a confirm dialog) needed one.
  if (input.approval_id && risk.risk !== 'external') {
    const r = session.approvals.consume(input.approval_id, binding);
    if (!r.ok) {
      if (r.status === 'pending') {
        const a = session.approvals.get(input.approval_id)!;
        result.approval = { approval_id: a.approval_id, status: a.status, summary: a.summary };
        return finish('needs_approval', { code: 'APPROVAL_PENDING', message: 'A human has not decided on this approval yet', hint: 'Poll browser_session_inspect or wait; do not retry in a tight loop.' });
      }
      return finish('blocked_by_policy', { code: 'APPROVAL_INVALID', message: r.reason, recoverable: false });
    }
    approved = true;
    warnings.push(`Executed under human approval ${input.approval_id}.`);
    session.timeline.append('approval_consumed', { approval_id: input.approval_id }, { tab_id: tab.id, action_id });
  }
  if (risk.risk === 'external') {
    if (input.approval_id) {
      const r = session.approvals.consume(input.approval_id, binding);
      if (!r.ok) {
        if (r.status === 'pending') {
          const a = session.approvals.get(input.approval_id)!;
          result.approval = { approval_id: a.approval_id, status: a.status, summary: a.summary };
          return finish('needs_approval', { code: 'APPROVAL_PENDING', message: 'A human has not decided on this approval yet', hint: 'Poll browser_session_inspect or wait; do not retry in a tight loop.' });
        }
        return finish('blocked_by_policy', { code: 'APPROVAL_INVALID', message: r.reason, recoverable: false });
      }
      approved = true;
      warnings.push(`Executed under human approval ${input.approval_id}.`);
      session.timeline.append('approval_consumed', { approval_id: input.approval_id }, { tab_id: tab.id, action_id });
    } else {
      const summary = approvalSummary();
      const a = session.approvals.request({ ...binding, task_id: session.taskId, summary, risk_reasons: risk.reasons });
      session.timeline.append('approval_requested', { approval_id: a.approval_id, summary }, { tab_id: tab.id, action_id });
      result.approval = { approval_id: a.approval_id, status: a.status, summary };
      return finish('needs_approval', {
        code: 'APPROVAL_REQUIRED',
        message: `This looks like an external side effect (${risk.reasons.join('; ')}). A human must approve it.`,
        hint: 'Ask the operator to approve it (operator console, `abr approve <id>`, or POST /v1/approvals/<id>), then repeat the same call with approval_id. Nothing was executed.',
      });
    }
  }

  // ---- preconditions
  const forced = !!input.force;
  if (forced) {
    if (!input.force_reason) return finish('failed', { code: 'FORCE_REASON_REQUIRED', message: 'force:true bypasses actionability checks and needs a force_reason' });
    warnings.push(`Actionability checks bypassed: ${input.force_reason}`);
  }
  if (resolved?.kind === 'element' && !forced) {
    const h = resolved.handle;
    const pre: Record<string, boolean | string> = { unique: true };
    pre.visible = (facts.visible as boolean) || (await waitState(h, 'visible', 700));
    if (!pre.visible && input.action !== 'scroll' && input.action !== 'upload') {
      result.preconditions = pre;
      return finish('failed', { code: 'ELEMENT_NOT_VISIBLE', message: `${describeTarget(input.target!)} exists but is not visible`, hint: 'It may be in a closed menu, collapsed section, or another viewport layout.' });
    }
    if (['click', 'dblclick', 'fill', 'clear', 'type', 'select', 'check', 'uncheck', 'upload', 'press'].includes(input.action)) {
      pre.enabled = (facts.enabled as boolean) || (await waitState(h, 'enabled', 700));
      if (!pre.enabled) {
        result.preconditions = pre;
        return finish('failed', { code: 'ELEMENT_DISABLED', message: `${describeTarget(input.target!)} is disabled`, hint: 'Look for a validation message or a prerequisite step that enables it.' });
      }
    }
    if (['fill', 'clear', 'type'].includes(input.action)) {
      pre.editable = (facts.editable as boolean) || (await waitState(h, 'editable', 500));
      if (!pre.editable) {
        result.preconditions = pre;
        return finish('failed', { code: 'ELEMENT_NOT_EDITABLE', message: `${describeTarget(input.target!)} is not editable` });
      }
    }
    if (facts.obscured_by) pre.obscured_by = String(facts.obscured_by);
    result.preconditions = pre;
  }

  // ---- execute
  const timeout = Math.min(input.timeout_ms ?? session.policy.config.action_timeout_ms, 30_000);
  const startSeq = session.timeline.seq;
  session.currentActionId = action_id;
  session.actionsCount++;
  session.timeline.append(
    'action_started',
    { action: input.action, target: input.target ? describeTarget(input.target) : undefined, resolved: result.resolved_target, risk: risk.risk, value: input.value !== undefined ? (input.sensitive || facts.type === 'password' ? '[REDACTED]' : truncate(session.redactor.text(input.value), 80)) : undefined },
    { tab_id: tab.id, action_id },
  );
  if (facts.type === 'password' && input.value) session.redactor.addLiteral(input.value);
  if (input.sensitive && input.value) session.redactor.addLiteral(input.value);
  const guard: ActionGuard = { action_id, approved, risk: risk.risk, held: [] };
  session.actionGuard = guard;

  try {
    const h = resolved?.kind === 'element' ? resolved.handle : undefined;
    const pt = resolved?.kind === 'point' ? resolved : undefined;
    const clickOpts = { button: input.button, modifiers: input.modifiers, force: forced, timeout };
    switch (input.action) {
      case 'click':
        if (pt) await page.mouse.click(pt.x, pt.y, { button: input.button });
        else await h!.click(clickOpts);
        break;
      case 'dblclick':
        if (pt) await page.mouse.dblclick(pt.x, pt.y, { button: input.button });
        else await h!.dblclick(clickOpts);
        break;
      case 'hover':
        if (pt) await page.mouse.move(pt.x, pt.y);
        else await h!.hover({ force: forced, timeout, modifiers: input.modifiers });
        break;
      case 'fill':
        if (input.value === undefined) throw new AbrError('INVALID_INPUT', 'fill needs value');
        await h!.fill(input.value, { force: forced, timeout });
        break;
      case 'clear':
        await h!.fill('', { force: forced, timeout });
        break;
      case 'type':
        if (input.value === undefined) throw new AbrError('INVALID_INPUT', 'type needs value');
        if (h) await h.focus();
        await page.keyboard.type(input.value, { delay: input.type_delay_ms ?? 0 });
        break;
      case 'press':
        if (!input.key) throw new AbrError('INVALID_INPUT', 'press needs key, e.g. "Enter", "Tab", "Control+A"');
        if (h) await h.press(input.key, { timeout });
        else await page.keyboard.press(input.key);
        break;
      case 'select': {
        const vals = input.values ?? (input.value !== undefined ? [input.value] : []);
        if (!vals.length) throw new AbrError('INVALID_INPUT', 'select needs value or values (option value or label)');
        if (facts.tag !== 'select') {
          warnings.push(`Selected: ${await pickFromList(page, h!, vals[0], timeout)}`);
          break;
        }
        let selected = await h!.selectOption(vals, { force: forced, timeout }).catch(async () => h!.selectOption(vals.map((label) => ({ label })), { force: forced, timeout }));
        if (!selected.length) selected = await h!.selectOption(vals.map((label) => ({ label })), { force: forced, timeout });
        warnings.push(`Selected: ${selected.join(', ')}`);
        break;
      }
      case 'check':
        await h!.check({ force: forced, timeout });
        break;
      case 'uncheck':
        await h!.uncheck({ force: forced, timeout });
        break;
      case 'scroll':
        if (h) {
          if (input.delta_x || input.delta_y) await h.evaluate(new Function('el', 'd', 'el.scrollBy(d.x, d.y)') as (el: unknown, d: unknown) => void, { x: input.delta_x ?? 0, y: input.delta_y ?? 0 });
          else await h.scrollIntoViewIfNeeded({ timeout });
        } else {
          await page.mouse.wheel(input.delta_x ?? 0, input.delta_y ?? 600);
          await page.waitForTimeout(150);
        }
        break;
      case 'drag': {
        if (!input.to) throw new AbrError('INVALID_INPUT', 'drag needs "to" target');
        const dest = await resolveTarget(session, tab, input.to, { waitMs: 1000 });
        const srcBox = pt ? { x: pt.x, y: pt.y, width: 0, height: 0 } : await h!.boundingBox();
        const dstBox = dest.kind === 'point' ? { x: dest.x, y: dest.y, width: 0, height: 0 } : await dest.handle.boundingBox();
        if (!srcBox || !dstBox) throw new AbrError('ELEMENT_NOT_VISIBLE', 'drag source or destination has no box');
        if (h) await h.hover({ timeout });
        else await page.mouse.move(srcBox.x, srcBox.y);
        await page.mouse.down();
        await page.mouse.move(dstBox.x + dstBox.width / 2, dstBox.y + dstBox.height / 2, { steps: 12 });
        await page.mouse.up();
        break;
      }
      case 'upload': {
        const paths = uploadPaths(session, input.files ?? []);
        if (!paths.length) throw new AbrError('INVALID_INPUT', 'upload needs files (names staged in the task upload directory)');
        const isFileInput = facts.tag === 'input' && facts.type === 'file';
        if (isFileInput) await h!.setInputFiles(paths, { timeout });
        else {
          const [chooser] = await Promise.all([page.waitForEvent('filechooser', { timeout }), h!.click({ timeout })]);
          await chooser.setFiles(paths);
        }
        warnings.push(`Uploaded ${paths.length} file(s) from the task upload directory.`);
        break;
      }
      case 'focus':
        await h!.focus();
        break;
      case 'blur':
        await h!.evaluate(new Function('el', 'el.blur()') as (el: unknown) => void);
        break;
    }
  } catch (e) {
    const c = e instanceof AbrError ? { status: abrStatus(e.code), code: e.code, message: e.message, hint: e.extra.hint } : classifyError(e, session);
    await session.settle(600).catch(() => undefined);
    if (session.actionGuard === guard) session.actionGuard = undefined;
    result.events = correlate(session, startSeq, action_id);
    session.currentActionId = undefined;
    if (guard.held.length || guard.refusedDialog) {
      const blocked = behaviourVerdict(session, input, risk.reasons, guard, binding, approvalSummary, result, tab.id);
      if (blocked) return finish(blocked.status, blocked.error);
    }
    if (c.status === 'timed_out' && !result.retry_safe) warnings.push('This action is not retry-safe: it may already have had an effect. Re-observe and check before repeating it.');
    try {
      result.page_after = { url: session.redactor.url(page.url()), title: await page.title() };
    } catch {
      /* page gone */
    }
    return finish(c.status, c);
  }

  // ---- settle, postcondition, evidence
  if (input.settle) await input.settle(action_id);
  else await session.settle(Math.min(input.settle_ms ?? 1200, 10_000));
  if (session.actionGuard === guard) session.actionGuard = undefined;
  if (guard.held.length || guard.refusedDialog) {
    const blocked = behaviourVerdict(session, input, risk.reasons, guard, binding, approvalSummary, result, tab.id);
    if (blocked) {
      result.events = correlate(session, startSeq, action_id);
      session.currentActionId = undefined;
      try {
        result.page_after = { url: session.redactor.url(page.url()), title: await page.title() };
      } catch {
        /* page gone */
      }
      return finish(blocked.status, blocked.error);
    }
  }
  let status: ActionStatus = 'success';
  let err: { code: string; message: string; hint?: string } | undefined;
  if (input.expect?.length) {
    const checks = await runChecks(session, tab, input.expect, { timeout_ms: input.expect_timeout_ms ?? 3000, action_id });
    const verdict = overallVerdict(checks);
    result.postcondition = {
      checked: true,
      passed: verdict === 'PASS',
      description: checks.map((c) => `${c.status} ${c.check.type}: ${c.message}`).join('; '),
      details: checks.map((c) => ({ status: c.status, type: c.check.type, observed: c.observed, evidence_id: c.evidence_id })),
    };
    result.evidence_refs.push(...checks.map((c) => c.evidence_id!).filter(Boolean));
    if (verdict !== 'PASS') {
      status = 'failed';
      err = { code: 'POSTCONDITION_NOT_MET', message: `The ${input.action} was executed but the expected outcome was not observed (${verdict})`, hint: 'Inspect events/diagnostics below before retrying; the input already happened.' };
      warnings.push('The input action itself was executed.');
    }
  } else {
    result.postcondition = { checked: false, description: 'No expected outcome was given; success means the browser accepted the input, not that the workflow succeeded.' };
  }
  result.events = correlate(session, startSeq, action_id);
  if (result.events.page_errors.length) warnings.push(`${result.events.page_errors.length} uncaught page error(s) during this action.`);
  if (result.events.requests.some((r) => (r.status ?? 0) >= 400 || r.failure)) warnings.push('Some requests triggered by this action failed; see events.requests.');
  try {
    if (input.screenshot_after && !page.isClosed()) {
      const shot = await session.screenshot(tab, { kind: 'viewport', action_id });
      result.evidence_refs.push(shot.artifact_id);
    }
    result.page_after = { url: session.redactor.url(page.url()), title: session.redactor.text(await page.title()) };
  } catch {
    /* page may have closed (e.g. a popup that closed itself) */
  }
  session.currentActionId = undefined;
  return finish(status, err);
}

/** Navigation through the same policy/evidence pipeline. */
export async function navigate(session: Session, input: { url?: string; op?: 'goto' | 'back' | 'forward' | 'reload'; tab_id?: string; wait_until?: 'load' | 'domcontentloaded' | 'networkidle' | 'commit'; settle?: (action_id: string) => Promise<void>; timeout_ms?: number }): Promise<ActionResult & { http_status?: number; redirect_chain?: string[] }> {
  return session.exclusive(async () => {
    const started = Date.now();
    const action_id = shortId('act');
    const op = input.op ?? 'goto';
    const res: ActionResult & { http_status?: number; redirect_chain?: string[] } = {
      schema_version: SCHEMA_VERSION,
      status: 'failed',
      action_id,
      session_id: session.id,
      action: op === 'goto' ? 'navigate' : op,
      executed_at: nowIso(),
      duration_ms: 0,
      retry_safe: true,
      evidence_refs: [],
      warnings: [],
    };
    const done = (status: ActionStatus, error?: { code: string; message: string; hint?: string }) => {
      res.status = status;
      if (error) res.error = { recoverable: true, ...error };
      res.duration_ms = Date.now() - started;
      session.timeline.append('action_finished', { action: res.action, status, error: error?.code }, { tab_id: res.tab_id, action_id });
      return res;
    };
    try {
      session.ensureUsable('act');
    } catch (e) {
      const err = e as AbrError;
      return done(err.code === 'SESSION_PAUSED' ? 'blocked_by_policy' : 'failed', err.toInfo());
    }
    let tab: TabState;
    try {
      tab = session.getTab(input.tab_id);
    } catch (e) {
      return done('failed', (e as AbrError).toInfo());
    }
    res.tab_id = tab.id;
    if (op === 'goto') {
      if (!input.url) return done('failed', { code: 'INVALID_INPUT', message: 'url is required' });
      const d = await session.policy.origin.check(input.url, 'navigation');
      if (!d.allowed) {
        session.timeline.append('policy_block', { url: session.redactor.url(input.url), kind: 'navigation', layer: 'navigation_precheck', reason: d.reason }, { tab_id: tab.id, action_id });
        return done('blocked_by_policy', { code: 'ORIGIN_NOT_ALLOWED', message: d.reason, hint: `Allowed origins: ${session.policy.config.allowed_origins.join(', ')}` });
      }
    }
    const startSeq = session.timeline.seq;
    session.currentActionId = action_id;
    session.actionsCount++;
    session.timeline.append('action_started', { action: res.action, url: input.url ? session.redactor.url(input.url) : undefined }, { tab_id: tab.id, action_id });
    const timeout = Math.min(input.timeout_ms ?? session.policy.config.navigation_timeout_ms, 120_000);
    const waitUntil = input.wait_until ?? 'load';
    try {
      const response =
        op === 'goto'
          ? await tab.page.goto(input.url!, { waitUntil, timeout })
          : op === 'back'
            ? await tab.page.goBack({ waitUntil, timeout })
            : op === 'forward'
              ? await tab.page.goForward({ waitUntil, timeout })
              : await tab.page.reload({ waitUntil, timeout });
      if (response) {
        res.http_status = response.status();
        const chain: string[] = [];
        let r = response.request().redirectedFrom();
        while (r) {
          chain.unshift(session.redactor.url(r.url()));
          r = r.redirectedFrom();
        }
        if (chain.length) res.redirect_chain = chain;
        if (response.status() >= 400) res.warnings.push(`Page responded with HTTP ${response.status()}.`);
      } else if (op !== 'goto') {
        res.warnings.push(op === 'reload' ? 'No response (same-document reload?)' : 'No history entry to go to, or a same-document navigation.');
      }
      if (input.settle) await input.settle(action_id);
      else await session.settle(800);
    } catch (e) {
      const msg = (e as Error).message;
      if (/net::ERR_/.test(msg)) {
        // Chromium commits its error page asynchronously; if we return now it interrupts the agent's
        // next navigation. Wait for it (bounded) so the tab is in a settled, reportable state.
        await tab.page.waitForURL((u) => u.protocol === 'chrome-error:', { waitUntil: 'commit', timeout: 1500 }).catch(() => undefined);
      } else if (/interrupted by another navigation/.test(msg)) {
        // Another navigation (page script, meta refresh, a late commit) superseded ours. Let it land and
        // report what actually happened rather than an opaque failure.
        await tab.page.waitForLoadState('load', { timeout: Math.min(timeout, 10_000) }).catch(() => undefined);
        await session.settle(500);
        session.currentActionId = undefined;
        res.events = correlate(session, startSeq, action_id);
        const now = tab.page.url();
        res.page_after = { url: session.redactor.url(now), title: session.redactor.text(await tab.page.title().catch(() => '')) };
        // Accept only with evidence: the document chain started at the requested URL and ended, with a
        // non-error status, on the page the tab now shows (covers redirects started from an error page).
        const docs = res.events.requests.filter((r) => r.resource_type === 'document');
        const last = docs[docs.length - 1];
        const chainLanded = !!last && sameDocumentUrl(docs[0].url, session.redactor.url(input.url ?? '')) && sameDocumentUrl(last.url, session.redactor.url(now)) && (last.status ?? 0) > 0 && (last.status ?? 0) < 400;
        if (op === 'goto' && (sameDocumentUrl(now, input.url!) || chainLanded) && !res.events.policy_blocks.length) {
          if (last?.status) res.http_status = last.status;
          res.warnings.push('Navigation was interrupted by another navigation but the requested page loaded.');
          return done('success');
        }
        return done('failed', { code: 'NAVIGATION_INTERRUPTED', message: `Another navigation superseded this one; the tab is now at ${res.page_after.url}`, hint: 'Observe the page before continuing.' });
      }
      session.currentActionId = undefined;
      res.events = correlate(session, startSeq, action_id);
      res.page_after = { url: session.redactor.url(tab.page.url()), title: await tab.page.title().catch(() => '') };
      if (/ERR_BLOCKED_BY_CLIENT/.test(msg) || res.events.policy_blocks.length) {
        return done('blocked_by_policy', { code: 'ORIGIN_NOT_ALLOWED', message: `Navigation was blocked by the origin policy${res.events.policy_blocks[0] ? `: ${res.events.policy_blocks[0].reason} (${res.events.policy_blocks[0].url})` : ''}` });
      }
      if (/Timeout/i.test(msg)) return done('timed_out', { code: 'NAVIGATION_TIMEOUT', message: msg.split('\n')[0], hint: 'The page may still be usable; observe it.' });
      let cause: string | undefined;
      try {
        const u = new URL(input.url ?? tab.page.url());
        cause = session.egress.upstreamError(`${u.hostname.replace(/^\[|\]$/g, '')}:${u.port || (u.protocol === 'https:' ? 443 : 80)}`);
      } catch {
        /* no URL */
      }
      if (cause) {
        return done('failed', { code: 'CONNECTION_FAILED', message: `Could not connect to the destination: ${cause.trim()}. It sent no HTTP response; this is a network/server availability problem, not an application error page.`, hint: 'Check that the server is up (browser_diagnostics deployment health), then retry.' });
      }
      return done('failed', { code: 'NAVIGATION_FAILED', message: session.redactor.text(msg.split('\n')[0]) });
    }
    session.currentActionId = undefined;
    res.events = correlate(session, startSeq, action_id);
    res.page_after = { url: session.redactor.url(tab.page.url()), title: session.redactor.text(await tab.page.title().catch(() => '')) };
    if (res.events.policy_blocks.length) res.warnings.push('Some requests were blocked by the origin policy.');
    return done('success');
  });
}

export function joinUpload(session: Session, name: string): string {
  return join(session.dirs.uploads, name);
}

/** Same URL ignoring the fragment (a goto to "/x#a" that lands on "/x#a" or "/x"). */
function sameDocumentUrl(a: string, b: string): boolean {
  try {
    const x = new URL(a);
    const y = new URL(b);
    x.hash = '';
    y.hash = '';
    return x.href === y.href;
  } catch {
    return a === b;
  }
}
