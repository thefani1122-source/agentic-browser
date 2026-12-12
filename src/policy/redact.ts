/**
 * Redaction of secrets and (optionally) personal data from anything that leaves the runtime
 * (spec §11.5). Applied to headers, bodies, URLs, console text, storage and observations.
 */
export const SENSITIVE_HEADER_NAMES = new Set([
  'authorization',
  'proxy-authorization',
  'cookie',
  'set-cookie',
  'x-api-key',
  'x-auth-token',
  'x-csrf-token',
  'x-xsrf-token',
  'x-amz-security-token',
  'x-goog-api-key',
  'api-key',
]);

// Long, unambiguous fragments match anywhere in a key; short ones (pin, otp, auth…) only as whole
// tokens, so "shipping", "author" or "spinner" are not redacted.
const SENSITIVE_FRAGMENT = /(password|passwd|passphrase|secret|token|api_?key|credential|cookie|private_?key|session|card_?number|access_?key|signature)/;
const SENSITIVE_TOKEN = /(^|[^a-z])(pass|pwd|pin|otp|totp|mfa|ssn|cvv|cvc|auth|authorization|jwt|sid)($|[^a-z])/;
function sensitiveKey(k: string): boolean {
  const n = k.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase();
  return SENSITIVE_FRAGMENT.test(n) || SENSITIVE_TOKEN.test(n);
}

const VALUE_PATTERNS: Array<[RegExp, string]> = [
  [/\bBearer\s+[A-Za-z0-9\-._~+/]+=*/g, 'Bearer [REDACTED]'],
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, '[REDACTED_JWT]'],
  [/\b(sk|pk|rk)[-_](live|test)[-_][A-Za-z0-9]{8,}\b/gi, '[REDACTED_KEY]'],
  [/\bsk-[A-Za-z0-9-]{16,}\b/g, '[REDACTED_KEY]'],
  [/\bgh[pousr]_[A-Za-z0-9]{20,}\b/g, '[REDACTED_KEY]'],
  [/\bAKIA[0-9A-Z]{16}\b/g, '[REDACTED_KEY]'],
  [/\bxox[abprs]-[A-Za-z0-9-]{10,}\b/g, '[REDACTED_KEY]'],
];

const EMAIL = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;
const PHONE = /(?<!\w)\+?\d[\d\s().-]{7,}\d(?!\w)/g;

export interface RedactionOptions {
  emails?: boolean;
  phones?: boolean;
  /** Extra literal secrets to scrub (e.g. test credentials the operator registered). */
  literals?: string[];
}

export class Redactor {
  readonly rulesApplied = new Set<string>();
  constructor(private opts: RedactionOptions = {}) {}

  get options(): RedactionOptions {
    return this.opts;
  }

  addLiteral(secret: string): void {
    if (secret && secret.length >= 4) {
      this.opts.literals = [...(this.opts.literals ?? []), secret];
    }
  }

  text(input: string | undefined | null): string {
    if (!input) return input ?? '';
    let s = input;
    for (const lit of this.opts.literals ?? []) {
      if (s.includes(lit)) {
        s = s.split(lit).join('[REDACTED_SECRET]');
        this.rulesApplied.add('registered_secret');
      }
    }
    for (const [re, rep] of VALUE_PATTERNS) {
      if (re.test(s)) {
        s = s.replace(re, rep);
        this.rulesApplied.add('token_pattern');
      }
      re.lastIndex = 0;
    }
    if (this.opts.emails && EMAIL.test(s)) {
      s = s.replace(EMAIL, '[REDACTED_EMAIL]');
      this.rulesApplied.add('email');
    }
    EMAIL.lastIndex = 0;
    if (this.opts.phones && PHONE.test(s)) {
      s = s.replace(PHONE, '[REDACTED_PHONE]');
      this.rulesApplied.add('phone');
    }
    PHONE.lastIndex = 0;
    return s;
  }

  headers(h: Record<string, string> | undefined): Record<string, string> {
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(h ?? {})) {
      if (SENSITIVE_HEADER_NAMES.has(k.toLowerCase()) || sensitiveKey(k)) {
        out[k] = `[REDACTED ${v.length} chars]`;
        this.rulesApplied.add('sensitive_header');
      } else {
        out[k] = this.text(v);
      }
    }
    return out;
  }

  url(raw: string): string {
    try {
      const u = new URL(raw);
      let changed = false;
      for (const key of [...u.searchParams.keys()]) {
        if (sensitiveKey(key)) {
          u.searchParams.set(key, 'REDACTED');
          changed = true;
        }
      }
      if (u.password) {
        u.password = 'REDACTED';
        changed = true;
      }
      if (changed) this.rulesApplied.add('url_param');
      return this.text(changed ? u.toString() : raw);
    } catch {
      return this.text(raw);
    }
  }

  /** Deep-redact a JSON value: sensitive keys are replaced, strings are pattern-scrubbed. */
  json(value: unknown, depth = 0): unknown {
    if (depth > 20) return '[TRUNCATED_DEPTH]';
    if (typeof value === 'string') return this.text(value);
    if (Array.isArray(value)) return value.map((v) => this.json(v, depth + 1));
    if (value && typeof value === 'object') {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
        if (sensitiveKey(k) && (typeof v === 'string' || typeof v === 'number')) {
          out[k] = '[REDACTED]';
          this.rulesApplied.add('sensitive_field');
        } else {
          out[k] = this.json(v, depth + 1);
        }
      }
      return out;
    }
    return value;
  }

  /** Redact a body by content type: JSON, form-encoded, or text. */
  body(body: string, contentType = ''): string {
    const ct = contentType.toLowerCase();
    if (ct.includes('json') || /^\s*[[{]/.test(body)) {
      try {
        return JSON.stringify(this.json(JSON.parse(body)));
      } catch {
        /* fall through */
      }
    }
    if (ct.includes('x-www-form-urlencoded')) {
      const p = new URLSearchParams(body);
      for (const key of [...p.keys()]) {
        if (sensitiveKey(key)) {
          p.set(key, 'REDACTED');
          this.rulesApplied.add('sensitive_field');
        }
      }
      return this.text(p.toString());
    }
    return this.text(body);
  }

  static isSensitiveKey(k: string): boolean {
    return sensitiveKey(k);
  }
}
