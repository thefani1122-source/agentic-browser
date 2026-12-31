import { existsSync, readdirSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { AbrError, type PermissionLevel } from '../contracts/types.js';
import { ApprovalManager } from '../policy/approvals.js';
import { capLevel, DEFAULT_POLICY, type SessionPolicyConfig } from '../policy/policy.js';
import { PlaywrightProvider } from '../provider/playwright.js';
import type { BrowserProvider, EngineName } from '../provider/types.js';
import { logger } from '../util/log.js';
import { Session, type SessionCreateOptions } from './session.js';

/** Operator-controlled server configuration. Agents can request less, never more. */
export interface ServerConfig {
  data_dir: string;
  headless: boolean;
  max_sessions: number;
  /** Highest permission level any session may get. */
  max_level: PermissionLevel;
  /** Whether sessions may be granted allow_sensitive_data. */
  allow_sensitive_data: boolean;
  allow_cdp_connect: boolean;
  retention_hours: number;
  default_allowed_origins: string[];
  /** Origins that are always considered "test environment" (enables test-data-only side-effect policy). */
  test_origins: string[];
  commands: Record<string, { cmd: string; args: string[]; cwd?: string; timeout_ms?: number }>;
  /** Apps on this machine need no allow-list entry and no approval (the agent tools' default). */
  allow_loopback?: boolean;
}

export const DEFAULT_SERVER_CONFIG: ServerConfig = {
  data_dir: '.abr-data',
  headless: true,
  max_sessions: 8,
  max_level: 'test_mutation',
  allow_sensitive_data: false,
  allow_cdp_connect: false,
  retention_hours: 24,
  default_allowed_origins: ['*'],
  test_origins: [],
  commands: {},
};

export interface CreateSessionRequest {
  task_id?: string;
  label?: string;
  engine?: EngineName;
  permission_level?: PermissionLevel;
  allowed_origins?: string[];
  block_private_network?: boolean;
  side_effect_policy?: 'test-data-only' | 'real-world';
  allow_sensitive_data?: boolean;
  start_url?: string;
  viewport?: { width: number; height: number };
  device?: string;
  locale?: string;
  timezone?: string;
  color_scheme?: 'light' | 'dark' | 'no-preference';
  acceptance_criteria?: string[];
  redact_emails?: boolean;
  redact_phones?: boolean;
  secrets?: string[];
  limits?: Partial<Pick<SessionPolicyConfig, 'max_actions' | 'max_tabs' | 'max_duration_ms' | 'action_timeout_ms' | 'navigation_timeout_ms'>>;
  connect_endpoint?: string;
}

export class SessionManager {
  readonly sessions = new Map<string, Session>();
  readonly approvals = new ApprovalManager();
  private sweeper?: NodeJS.Timeout;

  constructor(
    readonly config: ServerConfig,
    readonly provider: BrowserProvider = new PlaywrightProvider(),
  ) {
    this.sweepRetention();
    this.sweeper = setInterval(() => this.sweepRetention(), 60 * 60 * 1000);
    this.sweeper.unref();
  }

  async create(req: CreateSessionRequest): Promise<{ session: Session; warnings: string[] }> {
    const warnings: string[] = [];
    const live = [...this.sessions.values()].filter((s) => ['active', 'paused', 'starting', 'crashed'].includes(s.state));
    if (live.length >= this.config.max_sessions) {
      throw new AbrError('SESSION_LIMIT', `Server allows at most ${this.config.max_sessions} concurrent sessions`, { hint: 'Close an existing session first.' });
    }
    const requested = req.permission_level ?? DEFAULT_POLICY.level;
    const { level, capped } = capLevel(requested, this.config.max_level);
    if (capped) warnings.push(`permission_level "${requested}" exceeds the server ceiling; capped to "${level}"`);
    let sensitive = !!req.allow_sensitive_data;
    if (sensitive && !this.config.allow_sensitive_data) {
      sensitive = false;
      warnings.push('allow_sensitive_data was requested but the server does not permit it; sensitive values stay redacted');
    }
    const origins = req.allowed_origins?.length ? req.allowed_origins : this.config.default_allowed_origins;
    let sideEffect = req.side_effect_policy ?? 'real-world';
    if (sideEffect === 'test-data-only') {
      const allListed = origins.length > 0 && !origins.includes('*') && origins.every((o) => this.config.test_origins.includes(o) || /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(o));
      if (!allListed) {
        sideEffect = 'real-world';
        warnings.push('side_effect_policy "test-data-only" requires every allowed origin to be a registered test origin or localhost; using "real-world"');
      }
    }
    const lim = req.limits ?? {};
    const policy: SessionPolicyConfig = {
      ...DEFAULT_POLICY,
      level,
      allowed_origins: origins,
      block_private_network: req.block_private_network ?? true,
      allow_loopback: !!this.config.allow_loopback,
      side_effect_policy: sideEffect,
      allow_sensitive_data: sensitive,
      max_actions: Math.min(lim.max_actions ?? DEFAULT_POLICY.max_actions, 5000),
      max_tabs: Math.min(lim.max_tabs ?? DEFAULT_POLICY.max_tabs, 50),
      max_duration_ms: Math.min(lim.max_duration_ms ?? DEFAULT_POLICY.max_duration_ms, 8 * 3600_000),
      action_timeout_ms: Math.min(lim.action_timeout_ms ?? DEFAULT_POLICY.action_timeout_ms, 60_000),
      navigation_timeout_ms: Math.min(lim.navigation_timeout_ms ?? DEFAULT_POLICY.navigation_timeout_ms, 120_000),
    };
    const opts: SessionCreateOptions = {
      task_id: req.task_id,
      label: req.label,
      engine: req.engine ?? 'chromium',
      headless: this.config.headless,
      policy,
      redaction: { emails: !!req.redact_emails, phones: !!req.redact_phones, literals: (req.secrets ?? []).filter((s) => s.length >= 4) },
      viewport: req.viewport,
      device: req.device,
      locale: req.locale,
      timezone: req.timezone,
      color_scheme: req.color_scheme,
      acceptance_criteria: req.acceptance_criteria,
      start_url: req.start_url,
      connect_endpoint: req.connect_endpoint,
    };
    const session = new Session(opts, this.config.data_dir, this.provider, this.approvals);
    this.sessions.set(session.id, session);
    try {
      await session.start(this.config.allow_cdp_connect);
    } catch (e) {
      await session.close('closed').catch(() => undefined);
      this.sessions.delete(session.id);
      throw e;
    }
    logger.info('session created', { session_id: session.id, level, engine: opts.engine });
    return { session, warnings };
  }

  get(id: string): Session {
    const s = this.sessions.get(id);
    if (!s) throw new AbrError('SESSION_NOT_FOUND', `Unknown session ${id}`, { hint: 'Create one with browser_session_create.' });
    return s;
  }

  list(): Session[] {
    return [...this.sessions.values()];
  }

  async closeAll(): Promise<void> {
    await Promise.all(this.list().map((s) => s.close('closed').catch(() => undefined)));
    if (this.sweeper) clearInterval(this.sweeper);
  }

  /** Delete session directories older than the retention period (spec §11.5). */
  sweepRetention(): number {
    const dir = join(this.config.data_dir, 'sessions');
    if (!existsSync(dir)) return 0;
    const cutoff = Date.now() - this.config.retention_hours * 3600_000;
    let removed = 0;
    for (const name of readdirSync(dir)) {
      if (this.sessions.has(name)) continue;
      const p = join(dir, name);
      try {
        if (statSync(p).mtimeMs < cutoff) {
          rmSync(p, { recursive: true, force: true });
          removed++;
        }
      } catch {
        /* ignore */
      }
    }
    if (removed) logger.info('retention sweep', { removed });
    return removed;
  }
}
