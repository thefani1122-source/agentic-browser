import type { RiskClass } from './policy.js';

/**
 * Heuristic classification of an input action's side-effect risk (spec §11.7).
 *
 * This is deliberately conservative and explainable. It cannot see the server, so it reasons
 * about what the user-facing control says. Limitations are documented in docs/security-model.md:
 * a control with a misleading label can evade it, which is why origin allow-lists and test
 * environments remain the primary control.
 */
export interface RiskInput {
  action: string;
  /** Accessible name / text / value of the target, and of the form's submit control if relevant. */
  labels: string[];
  /** Element facts gathered in the page. */
  element?: {
    tag?: string;
    role?: string;
    type?: string;
    inForm?: boolean;
    formSubmitLabels?: string[];
    href?: string;
    /** Form behaviour (method, absolute action, whether it leaves the page's origin, password fields). */
    formMethod?: string;
    formAction?: string;
    formCrossOrigin?: boolean;
    formHasPassword?: boolean;
    /** Text around the control: its dialog's title/description, form legend, nearest heading. */
    context?: string[];
    linkTarget?: string;
    download?: boolean;
  };
  side_effect_policy: 'test-data-only' | 'real-world';
  /** The caller may raise (never lower) the risk. */
  declared?: RiskClass;
}

export interface RiskAssessment {
  risk: RiskClass;
  reasons: string[];
}

const EXTERNAL_PATTERNS: Array<[RegExp, string]> = [
  [/\b(pay|payment|purchase|buy|checkout|check out|place (the )?order|order now|confirm order|donate|subscribe|upgrade plan)\b/i, 'payment or purchase'],
  [/\b(send|submit (application|payment)|publish|post (it|now|publicly)?|tweet|share publicly|go live)\b/i, 'sends or publishes content'],
  [/\b(transfer|wire|withdraw)\b/i, 'moves money'],
  [/\bdelete (my |the |your )?account\b|\bclose account\b|\bdeactivate\b|\bunsubscribe\b|\bcancel (my |the )?subscription\b/i, 'account-level destructive change'],
  [/\b(change|reset) (password|email)\b|\bdisable (2fa|two-factor)\b/i, 'changes account security settings'],
];

const DELETE_PATTERN = /\b(delete|remove|destroy|erase|purge|wipe|drop)\b/i;
const MUTATION_PATTERN = /\b(save|create|add|update|edit|rename|archive|restore|upload|import|approve|reject|register|sign up|signup)\b/i;
const SUBMIT_TYPES = new Set(['submit', 'image']);
/** Labels that say nothing about what happens: the surrounding context decides ("OK" in "Delete your account?"). */
const GENERIC_LABEL = /^\s*(ok(ay)?|yes|y|confirm|continue|proceed|submit|done|next|go|apply|accept|agree|i agree|i'?m sure|do it|sure|got it|finish|complete|→|>|✓|✔)?\s*[.!]?\s*$/i;
/** Controls that back out; context must not turn "Cancel" in a delete dialog into a delete. */
const NEGATIVE_LABEL = /^\s*(cancel|no|close|back|keep|dismiss|not now|never ?mind|go back|stay|×|x)\s*[.!]?\s*$/i;

const ORDER: RiskClass[] = ['none', 'interaction', 'mutation', 'external'];
export function riskRank(r: RiskClass): number {
  return ORDER.indexOf(r);
}
function max(a: RiskClass, b: RiskClass): RiskClass {
  return ORDER.indexOf(a) >= ORDER.indexOf(b) ? a : b;
}

export function classifyRisk(input: RiskInput): RiskAssessment {
  const reasons: string[] = [];
  let risk: RiskClass = 'none';
  const a = input.action;

  // Pure observation-shaped input actions.
  if (['hover', 'scroll', 'focus', 'blur', 'mouse_move'].includes(a)) {
    risk = 'interaction';
    reasons.push(`${a} changes only pointer/focus state`);
  } else if (['fill', 'type', 'select', 'check', 'uncheck', 'clear'].includes(a)) {
    risk = 'interaction';
    reasons.push(`${a} edits a form control without submitting`);
  } else if (a === 'upload') {
    risk = 'mutation';
    reasons.push('upload sends a file to the page');
  } else if (a === 'handle_dialog') {
    risk = 'interaction';
    reasons.push('dialog response');
  } else {
    // click, dblclick, press, drag, coordinate clicks: may trigger behaviour.
    risk = 'interaction';
    reasons.push(`${a} may trigger page behaviour`);
  }

  const triggers = ['click', 'dblclick', 'press', 'tap', 'mouse_click', 'drag'].includes(a);
  if (triggers) {
    const labels = [...input.labels];
    const isSubmitKey = a === 'press';
    if (isSubmitKey || input.element?.type === 'submit' || SUBMIT_TYPES.has(input.element?.type ?? '')) {
      labels.push(...(input.element?.formSubmitLabels ?? []));
    }
    const own = input.labels.map((l) => l.trim()).filter(Boolean);
    const ownText = own.join(' ');
    const context = (input.element?.context ?? []).filter(Boolean);
    const generic = own.every((l) => GENERIC_LABEL.test(l));
    if (context.length && generic && !NEGATIVE_LABEL.test(ownText)) {
      labels.push(...context);
      reasons.push(`control label ${ownText ? `"${ownText.slice(0, 40)}"` : '(empty)'} is generic; classified by its context`);
    }
    const isSubmit = input.element?.type === 'submit' || SUBMIT_TYPES.has(input.element?.type ?? '') || (isSubmitKey && !!input.element?.inForm);
    if (isSubmit && input.element?.formCrossOrigin) {
      let origin = 'another origin';
      try {
        origin = new URL(input.element.formAction ?? '').origin;
      } catch {
        /* keep generic */
      }
      risk = max(risk, 'external');
      reasons.push(`submits form data to ${origin}, a different origin than the page${input.element.formHasPassword ? ' (the form contains a password field)' : ''}`);
    }
    if (isSubmit && !ownText && !(input.element?.formSubmitLabels ?? []).some(Boolean) && (input.element?.formMethod ?? 'get') !== 'get') {
      risk = max(risk, 'mutation');
      reasons.push(`unlabelled submit of a ${String(input.element?.formMethod).toUpperCase()} form`);
    }
    if (input.element?.download) reasons.push('link downloads a file');
    if (input.element?.linkTarget && input.element.linkTarget !== '_self') reasons.push(`link opens in "${input.element.linkTarget}"`);
    const text = labels.filter(Boolean).join(' | ');
    for (const [re, why] of EXTERNAL_PATTERNS) {
      if (re.test(text)) {
        risk = max(risk, 'external');
        reasons.push(`control text matches "${why}" (${re.source.slice(0, 40)}…)`);
      }
    }
    if (DELETE_PATTERN.test(text)) {
      if (input.side_effect_policy === 'test-data-only') {
        risk = max(risk, 'mutation');
        reasons.push('delete-like control in a declared test environment');
      } else {
        risk = max(risk, 'external');
        reasons.push('delete-like control outside a declared test environment');
      }
    } else if (MUTATION_PATTERN.test(text)) {
      risk = max(risk, 'mutation');
      reasons.push('control text suggests creating or changing data');
    }
    if ((input.element?.type === 'submit' || (isSubmitKey && input.element?.inForm)) && risk === 'interaction') {
      reasons.push('submits a form (classified as interaction: no mutation/external wording found)');
    }
  }

  if (input.declared && ORDER.indexOf(input.declared) > ORDER.indexOf(risk)) {
    risk = input.declared;
    reasons.push(`caller declared risk "${input.declared}"`);
  }
  return { risk, reasons };
}

/** Whether repeating the action after an uncertain outcome is safe (spec §6.4). */
export function isRetrySafe(action: string, risk: RiskClass): boolean {
  if (['hover', 'scroll', 'focus', 'blur', 'fill', 'select', 'check', 'uncheck', 'clear', 'mouse_move'].includes(action)) return true;
  if (action === 'navigate' || action === 'reload' || action === 'back' || action === 'forward') return true;
  return risk === 'none';
}
