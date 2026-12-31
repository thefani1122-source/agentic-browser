import { existsSync, readdirSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { AbrError, type PermissionLevel } from '../contracts/types.js';
import { ApprovalManager } from '../policy/approvals.js';
import { capLevel, DEFAULT_POLICY, type SessionPolicyConfig } from '../policy/policy.js';
import { computeEffective, parseOriginEntry, ServerResolver, SystemResolver, validateGrant, validateServerNetwork, type HostResolver, type ServerNetworkPolicy, type TaskGrant } from '../policy/network.js';
import { PlaywrightProvider } from '../provider/playwright.js';
import type { BrowserProvider, EngineName } from '../provider/types.js';
import { logger } from '../util/log.js';
import type { CommandSpec } from '../integrations/command-runner.js';
import type { ConnectorsConfig } from '../integrations/observability.js';
import { loadArtifactKey, type ArtifactKey } from '../evidence/keys.js';
import { Session, type SessionCreateOptions, type WriteGuardMode } from './session.js';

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
  /**
   * Public network maximum for every session ("*" = any public origin; private addresses are never
   * included). Agents can only narrow it. See policy/network.ts.
   */
  allowed_origins: string[];
  /** Exact origins that may reach private/loopback addresses. Operator-only; no wildcards. */
  private_origins: string[];
  /** Whether operators may add per-task network grants at runtime (operator token). */
  allow_operator_grants: boolean;
  /** Explicit DNS servers for policy decisions and the egress proxy (default: system resolver). */
  dns_servers?: string[];
  /** Origins used when an agent requests none (must be inside allowed_origins/private_origins). */
  default_allowed_origins: string[];
  /** Origins that are always considered "test environment" (enables test-data-only side-effect policy). */
  test_origins: string[];
  /** Launch Chromium with its OS sandbox (seccomp-bpf, namespaces). Requires a non-root server. */
  chromium_sandbox: boolean;
  /** Behavioural write guard for writes to non-test origins (see WriteGuardMode). Operator-only. */
  write_guard: WriteGuardMode;
  /** Operator-allow-listed commands (see CommandSpec: env allow-list, limits, run_as). */
  commands: Record<string, CommandSpec>;
  /** Observability connectors (logs, read-only DB, tracing, metrics, deployment health). Operator-only. */
  connectors?: ConnectorsConfig;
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
  allowed_origins: ['*'],
  private_origins: [],
  allow_operator_grants: true,
  default_allowed_origins: ['*'],
  chromium_sandbox: false,
  write_guard: 'actions',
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
  /** Principal that created the session (set by the interface layer, never by the agent). */
  owner?: string;
}

export class SessionManager {
  readonly sessions = new Map<string, Session>();
  readonly approvals = new ApprovalManager();
  readonly grants = new Map<string, TaskGrant>();
  readonly resolver: HostResolver;
  /** Loaded once at startup; undefined means artifacts are stored unencrypted (reported). */
  readonly artifactKey?: ArtifactKey;
  readonly network: ServerNetworkPolicy;
  private sweeper?: NodeJS.Timeout;

  constructor(
    readonly config: ServerConfig,
    readonly provider: BrowserProvider = new PlaywrightProvider(),
  ) {
    this.network = {
      allowed_origins: config.allowed_origins,
      private_origins: config.private_origins,
      default_origins: config.default_allowed_origins,
      allow_operator_grants: config.allow_operator_grants,
    };
    // Refuse to start with an unsafe or contradictory network configuration.
    validateServerNetwork(this.network, config.test_origins);
    this.artifactKey = loadArtifactKey({ dataDir: config.data_dir });
    this.resolver = config.dns_servers?.length ? new ServerResolver(config.dns_servers) : new SystemResolver();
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
    if (req.engine && req.engine !== 'chromium') warnings.push(`engine "${req.engine}": the network-security suite has not been verified on this engine (capabilities.verification); prefer chromium for untrusted sites`);
    if (capped) warnings.push(`permission_level "${requested}" exceeds the server ceiling; capped to "${level}"`);
    let sensitive = !!req.allow_sensitive_data;
    if (sensitive && !this.config.allow_sensitive_data) {
      sensitive = false;
      warnings.push('allow_sensitive_data was requested but the server does not permit it; sensitive values stay redacted');
    }
    // ---- network: effective = agent request ∩ (server policy ∪ operator task grant). Never wider.
    if (req.block_private_network === false) {
      throw new AbrError('POLICY_ESCALATION_DENIED', 'Agents cannot disable private-network protection', {
        hint: 'Private or loopback targets are reachable only through operator grants (server --private-origin, or POST /v1/grants with the operator token).',
        recoverable: false,
      });
    }
    const grant = this.activeGrant(req.task_id);
    const effective = computeEffective(this.network, grant, req.allowed_origins);
    const origins = effective.allowed_origins;
    const testOrigins = new Set([...this.config.test_origins, ...(grant?.test_origins ?? [])].map((o) => parseOriginEntry(o, 'test_origins').canonical));
    let sideEffect = req.side_effect_policy ?? 'real-world';
    if (sideEffect === 'test-data-only') {
      // Only operator-registered test origins count; being on localhost does not make data disposable.
      const allListed = origins.length > 0 && origins.every((o) => testOrigins.has(o));
      if (!allListed) {
        sideEffect = 'real-world';
        warnings.push('side_effect_policy "test-data-only" requires every allowed origin to be an operator-registered test origin; using "real-world"');
      }
    }
    const lim = req.limits ?? {};
    const policy: SessionPolicyConfig = {
      ...DEFAULT_POLICY,
      level,
      allowed_origins: origins,
      private_origins: effective.private_origins,
      test_origins: [...testOrigins].filter((o) => origins.includes(o)),
      block_private_network: true,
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
      network_layers: effective.layers,
      chromium_sandbox: this.config.chromium_sandbox,
      write_guard: this.config.write_guard ?? 'actions',
      trace_propagation_origins: this.config.connectors?.tracing?.propagate_origins,
      owner: req.owner,
    };
    const session = new Session(opts, this.config.data_dir, this.provider, this.approvals, this.resolver, this.artifactKey ?? null);
    this.sessions.set(session.id, session);
    try {
      await session.start(this.config.allow_cdp_connect);
    } catch (e) {
      await session.close('closed').catch(() => undefined);
      this.sessions.delete(session.id);
      throw e;
    }
    logger.info('session created', { session_id: session.id, permission_level: level, engine: opts.engine });
    return { session, warnings };
  }

  /** Operator-only (callers must have checked the operator role). */
  grant(g: Omit<TaskGrant, 'granted_at'>): TaskGrant {
    validateGrant(this.network, g);
    const canon = (xs?: string[]) => xs?.map((x) => parseOriginEntry(x, 'grant').canonical);
    const full: TaskGrant = { ...g, allowed_origins: canon(g.allowed_origins), private_origins: canon(g.private_origins) ?? [], test_origins: canon(g.test_origins) ?? [], granted_at: new Date().toISOString() };
    this.grants.set(g.task_id, full);
    logger.info('task grant', { task_id: g.task_id, by: g.granted_by, private_origins: full.private_origins?.length ?? 0 });
    return full;
  }

  revokeGrant(taskId: string): boolean {
    return this.grants.delete(taskId);
  }

  activeGrant(taskId: string | undefined): TaskGrant | undefined {
    if (!taskId) return undefined;
    const g = this.grants.get(taskId);
    if (g?.expires_at && Date.parse(g.expires_at) < Date.now()) {
      this.grants.delete(taskId);
      return undefined;
    }
    return g;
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
    // Ended sessions are evicted and their data deleted once past retention. (Before, every session
    // ever created stayed in memory and was skipped here, so nothing of a closed session was deleted
    // while the server ran.)
    for (const [id, s] of this.sessions) {
      if (s.closedAt === undefined || s.closedAt >= cutoff) continue;
      this.sessions.delete(id);
      try {
        rmSync(join(dir, id), { recursive: true, force: true });
        removed++;
      } catch {
        /* ignore */
      }
    }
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
