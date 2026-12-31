import { mkdirSync, readFileSync, statSync, unlinkSync } from 'node:fs';
import { basename, join } from 'node:path';
import type { BrowserContext, BrowserContextOptions, ConsoleMessage, Dialog, Download, Frame, Page, Request, Route, WebSocketRoute } from 'playwright';
import { playwright } from '../provider/load.js';
import {
  AbrError,
  type AcceptanceCriterion,
  type ArtifactMeta,
  type BrowserCapabilities,
  type EvidenceItem,
  type SessionState,
} from '../contracts/types.js';
import { CdpPageAdapter } from '../cdp/adapter.js';
import { ArtifactStore } from '../evidence/artifacts.js';
import type { ArtifactKey } from '../evidence/keys.js';
import { Timeline } from '../evidence/timeline.js';
import { VITALS_INIT, pageFn } from '../observation/inpage.js';
import type { ApprovalManager } from '../policy/approvals.js';
import { isLoopbackUrl } from '../policy/origin.js';
import { EgressProxy } from '../network/egress-proxy.js';
import { canonicalOrigin, type HostResolver } from '../policy/network.js';
import { traceparentFor } from '../integrations/observability.js';
import { SessionPolicy, type RiskClass, type SessionPolicyConfig } from '../policy/policy.js';
import { classifyRisk, riskRank } from '../policy/risk.js';
import { Redactor, type RedactionOptions } from '../policy/redact.js';
import type { BrowserHandle, BrowserProvider, EngineName } from '../provider/types.js';
import { newId, nowIso, shortId, sleep, truncate } from '../util/ids.js';
import { logger } from '../util/log.js';

export interface RefRecord {
  frame_id: string;
  role: string;
  name: string;
  tag: string;
  revision: number;
}

export interface VisualRecord {
  artifact_id: string;
  tab_id: string;
  url: string;
  layout_signature: string;
  scroll_x: number;
  scroll_y: number;
  viewport_width: number;
  viewport_height: number;
  captured_at: number;
}

export interface TabState {
  id: string;
  page: Page;
  created_at: string;
  opener_tab_id?: string;
  cdp?: CdpPageAdapter;
  revision: number;
  refBase: number;
  refs: Map<string, RefRecord>;
  frameIds: Map<Frame, string>;
  frameCounter: number;
  screenshots: Map<string, VisualRecord>;
  armedDialog?: { accept: boolean; prompt_text?: string };
  crashed: boolean;
  closed: boolean;
  lastUrl: string;
  /** Resolves once listeners and the CDP adapter (incl. redirect guard) are attached. */
  ready?: Promise<void>;
  /** In-flight correction navigation after a policy violation; awaited before the next action. */
  correction?: Promise<void>;
  /** Closed deliberately (agent/tab limit), as opposed to closed because the browser died. */
  closedByAgent?: boolean;
}

export interface NetworkRecord {
  request_id: string;
  /** 1, 2, 3… in this session: the short name used in agent replies. */
  n: number;
  seq: number;
  tab_id: string;
  frame_url?: string;
  method: string;
  url: string;
  resource_type: string;
  is_navigation: boolean;
  started_at: string;
  action_id?: string;
  status?: number;
  status_text?: string;
  ok?: boolean;
  failure?: string;
  blocked_by_policy?: string;
  finished: boolean;
  from_service_worker?: boolean;
  mime?: string;
  response_bytes?: number;
  timing?: { dns_ms?: number; connect_ms?: number; ttfb_ms?: number; total_ms?: number };
  redirected_from?: string;
  request_headers?: Record<string, string>;
  response_headers?: Record<string, string>;
  request_body?: string;
  response_body?: string;
  body_note?: string;
  /** Set once the body was read (or found unreadable); `finished` comes a moment earlier. */
  complete?: boolean;
  /** Where the page sent it from: call frames, innermost first. */
  initiator?: Array<{ url: string; line: number; column: number; fn: string }>;
}

/** One WebSocket or server-sent-events message. */
export interface MessageRecord {
  seq: number;
  ts: string;
  channel: 'websocket' | 'sse';
  direction: 'sent' | 'received';
  url: string;
  data: string;
  action_id?: string;
}

export interface ConsoleRecord {
  seq: number;
  ts: string;
  tab_id: string;
  source: 'console' | 'page_error' | 'browser_log';
  level: string;
  text: string;
  location?: string;
  stack?: string;
  action_id?: string;
}

export interface SessionCreateOptions {
  task_id?: string;
  engine: EngineName;
  headless: boolean;
  policy: SessionPolicyConfig;
  redaction: RedactionOptions;
  viewport?: { width: number; height: number };
  device?: string;
  locale?: string;
  timezone?: string;
  color_scheme?: 'light' | 'dark' | 'no-preference';
  acceptance_criteria?: string[];
  start_url?: string;
  label?: string;
  connect_endpoint?: string;
  /** Extra scripts that run in every document before the page's own. */
  init_scripts?: string[];
  /** How the effective network policy was derived (server / task grant / request / effective). */
  network_layers?: unknown;
  chromium_sandbox?: boolean;
  /** Behavioural write guard (server config, never agent-controlled). See WriteGuardMode. */
  write_guard?: WriteGuardMode;
  /** Principal that created the session; other agent principals cannot see it. */
  owner?: string;
  /** Origins (from the operator's tracing connector) that receive a W3C traceparent header. */
  trace_propagation_origins?: string[];
}

const MAX_RECORDS = 3000;

/**
 * Behavioural write guard (docs/security-model.md, "Side effects"). Labels can lie, so the runtime
 * also watches what an action does: a request with a non-safe method (anything but GET, HEAD,
 * OPTIONS) to an origin that is not an operator test origin is aborted in the browser before it
 * leaves, unless the action carries a consumed human approval.
 *  - "actions": writes made while an agent input action (and its settle window) is in progress.
 *  - "strict":  also page-initiated writes outside any action (timers, background sync).
 *  - "off":     label classification only (explicit operator opt-out; reported in the summary).
 */
export type WriteGuardMode = 'actions' | 'strict' | 'off';

export interface HeldWrite {
  method: string;
  url: string;
  resource_type: string;
  reason: string;
}

/** Per-action guard state, set by the action engine around execution. */
export interface ActionGuard {
  action_id: string;
  /** A human approval was consumed for this action: its writes and confirm dialogs may proceed. */
  approved: boolean;
  /** Risk already assessed for the action; a dialog only matters if it raises it. */
  risk: RiskClass;
  held: HeldWrite[];
  refusedDialog?: { message: string; risk: RiskClass; reasons: string[] };
}

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/**
 * Test hook (ABR_ENABLE_TEST_HOOKS=1 and ABR_TEST_DISABLE_BROWSER_GUARDS=1 only): switch off the
 * browser-level network guards (route interception, CDP redirect guard, navigation post-check,
 * service-worker init script) so
 * the adversarial suite can prove the egress proxy blocks on its own. Never set in production;
 * the production profile refuses to start with test hooks enabled.
 */
/**
 * Refuses service worker registration in every frame and realm. Playwright's serviceWorkers:
 * 'block' only replaces navigator.serviceWorker.register on the instance, which page script can
 * bypass with ServiceWorkerContainer.prototype.register.call(...) (found by the adversarial suite).
 * This replaces the prototype method with a non-configurable, non-writable one that rejects.
 * It is one layer: the route layer and the egress proxy also refuse "Service-Worker: script" fetches.
 */
const NO_SERVICE_WORKER_INIT = `(() => {
  const C = globalThis.ServiceWorkerContainer;
  if (!C || !C.prototype) return;
  const refuse = function register() { return Promise.reject(new DOMException('Service worker registration is disabled by the browser runtime policy', 'SecurityError')); };
  try { Object.defineProperty(C.prototype, 'register', { value: refuse, writable: false, configurable: false, enumerable: true }); } catch {}
  try { if (navigator.serviceWorker && Object.prototype.hasOwnProperty.call(navigator.serviceWorker, 'register')) delete navigator.serviceWorker.register; } catch {}
})();`;

/**
 * Fields masked (painted over) in every screenshot and live-view frame: passwords, payment card
 * data, one-time codes, and fields whose name/id/autocomplete look secret, plus anything the page
 * or operator marks with data-abr-mask / data-sensitive. Masking covers form fields; secrets shown
 * as ordinary page text are not recognised visually (docs/security-model.md, "Artifacts").
 */
export const SENSITIVE_MASK_SELECTORS = [
  'input[type=password]',
  'input[autocomplete^="cc-" i]',
  'input[autocomplete="one-time-code" i]',
  'input[autocomplete="current-password" i]',
  'input[autocomplete="new-password" i]',
  'input[name*="card" i]',
  'input[id*="card" i]',
  'input[name*="cvv" i]',
  'input[name*="cvc" i]',
  'input[id*="cvv" i]',
  'input[id*="cvc" i]',
  'input[name*="otp" i]',
  'input[name*="ssn" i]',
  'input[name*="iban" i]',
  'input[name*="secret" i]',
  'input[name*="token" i]',
  'input[name*="pin" i]:not([name*="ping" i]):not([name*="pinned" i])',
  '[data-abr-mask]',
  '[data-sensitive]',
].join(', ');

function browserGuardsDisabled(): boolean {
  return process.env.ABR_ENABLE_TEST_HOOKS === '1' && process.env.ABR_TEST_DISABLE_BROWSER_GUARDS === '1';
}
const BODY_CAPTURE_LIMIT = 64 * 1024;
const TEXTUAL = /json|text|xml|javascript|x-www-form-urlencoded|graphql/i;

export class Session {
  readonly id = newId('sess');
  readonly taskId: string;
  readonly createdAt = nowIso();
  readonly expiresAt: number;
  readonly policy: SessionPolicy;
  readonly redactor: Redactor;
  readonly timeline: Timeline;
  readonly artifacts: ArtifactStore;
  readonly dirs: { root: string; artifacts: string; uploads: string; downloads: string };
  state: SessionState = 'starting';
  browser!: BrowserHandle;
  context!: BrowserContext;
  capabilities!: BrowserCapabilities;
  tabs = new Map<string, TabState>();
  activeTabId = '';
  network: NetworkRecord[] = [];
  consoleLog: ConsoleRecord[] = [];
  messages: MessageRecord[] = [];
  evidence: EvidenceItem[] = [];
  criteria: AcceptanceCriterion[] = [];
  lifecycle: Array<{ tab_id: string; name: string; frame: string; seq: number }> = [];
  actionsCount = 0;
  observationsCount = 0;
  currentActionId?: string;
  /** Set by the action engine while an input action executes and settles. */
  actionGuard?: ActionGuard;
  /** Writes blocked outside any action (strict mode), most recent last. */
  readonly unattributedWrites: HeldWrite[] = [];
  /** Commands running for this session; aborted (process group killed) when the session ends. */
  readonly runningCommands = new Set<AbortController>();
  /** When the session ended (retention is counted from here). */
  closedAt?: number;
  inflight = 0;
  private requestCount = 0;
  traceState = { playwright: false, performance: false };
  closedReason?: string;
  label?: string;
  private byRequest = new WeakMap<Request, NetworkRecord>();
  private blockedRequests = new WeakMap<Request, string>();
  /** Redirect hops blocked by the CDP interceptor, by URL (they have no Route object). */
  private redirectBlocks = new Map<string, string>();
  private contextOptions!: BrowserContextOptions;
  private initiators: Array<{ url: string; method: string; stack: NonNullable<NetworkRecord['initiator']> }> = [];
  /** Network enforcement below the browser: every context's traffic goes through it. */
  readonly egress: EgressProxy;
  readonly owner?: string;

  constructor(
    readonly opts: SessionCreateOptions,
    readonly dataDir: string,
    readonly provider: BrowserProvider,
    readonly approvals: ApprovalManager,
    resolver?: HostResolver,
    artifactKey?: ArtifactKey | null,
  ) {
    this.taskId = opts.task_id || newId('task');
    this.label = opts.label;
    this.owner = opts.owner;
    this.policy = new SessionPolicy(opts.policy, resolver);
    this.egress = new EgressProxy(() => this.policy.origin, {
      onDecision: (e) => {
        if (e.allowed) return;
        this.timeline.append('policy_block', { url: `${e.kind === 'connect' ? 'tunnel' : 'http'}://${e.host}:${e.port}`, kind: 'egress', layer: 'egress_proxy', reason: e.reason }, { action_id: this.currentActionId });
      },
    });
    this.redactor = new Redactor({ ...opts.redaction });
    this.expiresAt = Date.now() + opts.policy.max_duration_ms;
    const root = join(dataDir, 'sessions', this.id);
    this.dirs = { root, artifacts: join(root, 'artifacts'), uploads: join(root, 'uploads'), downloads: join(root, 'downloads') };
    for (const d of Object.values(this.dirs)) mkdirSync(d, { recursive: true, mode: 0o700 });
    this.timeline = new Timeline(this.id, join(root, 'events.jsonl'));
    this.artifacts = new ArtifactStore(this.dirs.artifacts, this.id, opts.policy.max_artifact_bytes, artifactKey);
    this.criteria = (opts.acceptance_criteria ?? []).map((text, i) => ({ id: `c${i + 1}`, text, status: 'NOT TESTED', evidence_refs: [] }));
  }

  // ---------------------------------------------------------------- lifecycle

  private launchOptions() {
    return { engine: this.opts.engine, headless: this.opts.headless, downloadsPath: this.dirs.downloads, chromiumSandbox: this.opts.chromium_sandbox };
  }

  async start(allowConnect: boolean): Promise<void> {
    await this.egress.start();
    if (this.opts.connect_endpoint) {
      if (!allowConnect) throw new AbrError('BLOCKED_BY_POLICY', 'Connecting to an existing browser is disabled on this server (--allow-cdp-connect)');
      this.browser = await this.provider.connect({ engine: 'chromium', endpoint: this.opts.connect_endpoint });
    } else {
      this.browser = await this.provider.launch(this.launchOptions());
    }
    this.capabilities = await this.provider.listCapabilities(this.browser);
    if (this.opts.connect_endpoint) this.capabilities.mode.location = 'remote';
    this.browser.browser.on('disconnected', () => this.onBrowserDisconnected());
    await this.openContext();
    this.state = 'active';
    this.timeline.append('session_created', {
      task_id: this.taskId,
      engine: this.browser.engine,
      browser_version: this.browser.version,
      level: this.policy.config.level,
      allowed_origins: this.policy.config.allowed_origins,
      criteria: this.criteria.map((c) => c.id),
    });
    if (this.opts.start_url) {
      const tab = this.activeTab();
      const decision = await this.policy.origin.check(this.opts.start_url, 'navigation');
      if (!decision.allowed) throw new AbrError('BLOCKED_BY_POLICY', `start_url blocked: ${decision.reason}`);
      await tab.page.goto(this.opts.start_url, { timeout: this.policy.config.navigation_timeout_ms, waitUntil: 'load' }).catch((e: Error) => {
        this.timeline.append('navigation_error', { url: this.opts.start_url, error: e.message.split('\n')[0] }, { tab_id: tab.id });
      });
    }
  }

  private async openContext(): Promise<void> {
    const deviceDesc = this.opts.device ? (await playwright()).devices[this.opts.device] : undefined;
    if (this.opts.device && !deviceDesc) throw new AbrError('INVALID_INPUT', `Unknown device "${this.opts.device}". Use a Playwright device name such as "iPhone 13" or "Pixel 7".`);
    this.contextOptions = {
      ...(deviceDesc ?? {}),
      ...(this.opts.viewport && !deviceDesc ? { viewport: this.opts.viewport } : {}),
      ...(!deviceDesc && !this.opts.viewport ? { viewport: { width: 1280, height: 800 } } : {}),
      locale: this.opts.locale,
      timezoneId: this.opts.timezone,
      colorScheme: this.opts.color_scheme,
      acceptDownloads: true,
      // Service workers could bypass request interception (and with it the origin policy).
      serviceWorkers: 'block',
      ignoreHTTPSErrors: false,
      bypassCSP: false,
      // Layer 3 of the network boundary: all of this context's traffic, from every frame, worker,
      // popup and redirect hop, goes through the session's egress proxy. No bypass list.
      proxy: { server: this.egress.serverUrl, username: this.egress.username, password: this.egress.password },
    };
    const ctx = await this.provider.createContext(this.browser, this.contextOptions);
    this.context = ctx.context;
    if (!browserGuardsDisabled()) await this.context.addInitScript({ content: NO_SERVICE_WORKER_INIT });
    await this.context.addInitScript({ content: VITALS_INIT });
    for (const content of this.opts.init_scripts ?? []) await this.context.addInitScript({ content });
    await this.context.route('**/*', (route) => this.onRoute(route));
    await this.context.routeWebSocket(/.*/, (ws) => this.onWebSocket(ws));
    this.context.on('page', (page) => {
      void this.registerTab(page);
    });
    const page = this.context.pages()[0] ?? (await this.context.newPage());
    // Always await: the context's 'page' event may have started registration first; this waits
    // until listeners and the redirect guard are attached before the session is reported ready.
    await this.registerTab(page);
  }

  private onBrowserDisconnected(): void {
    if (this.state === 'active' || this.state === 'paused') {
      this.state = 'crashed';
      this.timeline.append('browser_disconnected', { reason: 'browser process exited or connection lost' });
      logger.warn('browser disconnected', { session_id: this.id });
    }
  }

  /** Relaunch after a crash. Evidence and artifacts are kept; page state (DOM, JS memory) is not. */
  async recover(): Promise<{ reopened: string[]; failed?: Array<{ url: string; error: string }> }> {
    // After a browser crash every page reports 'close'; only tabs the agent closed on purpose stay closed.
    const urls = [...this.tabs.values()].filter((t) => (this.state === 'crashed' ? !t.closedByAgent : !t.closed)).map((t) => t.lastUrl).filter((u) => u && u !== 'about:blank' && !u.startsWith('chrome-error:'));
    const crashedTabs = [...this.tabs.values()].filter((t) => t.crashed);
    if (this.state !== 'crashed' && crashedTabs.length === 0) {
      return { reopened: [] };
    }
    const reopened: string[] = [];
    const failed: Array<{ url: string; error: string }> = [];
    const reopen = async (page: Page, url: string) => {
      try {
        await page.goto(url, { timeout: this.policy.config.navigation_timeout_ms });
        reopened.push(this.redactor.url(url));
      } catch (e) {
        failed.push({ url: this.redactor.url(url), error: this.redactor.text((e as Error).message.split('\n')[0]) });
      }
    };
    if (this.state === 'crashed') {
      await this.provider.closeBrowser(this.browser).catch(() => undefined);
      this.tabs.clear();
      this.activeTabId = '';
      this.browser = await this.provider.launch(this.launchOptions());
      this.browser.browser.on('disconnected', () => this.onBrowserDisconnected());
      await this.openContext();
      this.state = 'active';
      for (const [i, url] of urls.entries()) {
        const page = i === 0 ? this.activeTab().page : await this.context.newPage();
        if (i > 0) await this.registerTab(page);
        await reopen(page, url);
      }
      const firstTab = [...this.tabs.values()].find((t) => !t.closed);
      if (firstTab) this.activeTabId = firstTab.id;
    } else {
      for (const t of crashedTabs) {
        const url = t.lastUrl;
        await t.page.close().catch(() => undefined);
        t.closed = true;
        this.tabs.delete(t.id);
        const page = await this.context.newPage();
        const nt = await this.registerTab(page);
        this.activeTabId = nt.id;
        if (url && url !== 'about:blank') await reopen(page, url);
      }
    }
    this.timeline.append('session_recovered', { reopened, failed });
    return { reopened, failed };
  }

  async close(reason: 'closed' | 'cancelled' | 'expired' = 'closed'): Promise<void> {
    if (this.state === 'closed' || this.state === 'cancelled' || this.state === 'expired') return;
    this.state = reason;
    this.closedReason = reason;
    this.closedAt = Date.now();
    this.approvals.expireSession(this.id);
    for (const ac of this.runningCommands) ac.abort();
    this.timeline.append('session_closed', { reason, actions: this.actionsCount, artifacts: this.artifacts.list().length });
    try {
      if (this.browser?.launched) await this.provider.closeBrowser(this.browser);
      else if (this.context) await this.context.close();
    } catch {
      /* already gone */
    }
    await this.egress.stop().catch(() => undefined);
    await this.timeline.close();
  }

  private lock: Promise<unknown> = Promise.resolve();

  /** Serialize state-changing operations so action/event attribution stays correct. */
  exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const go = async () => {
      // Never act on a tab whose guards are still attaching, or while a policy correction is in flight.
      await Promise.all([...this.tabs.values()].flatMap((t) => [t.ready, t.correction]).filter(Boolean));
      return fn();
    };
    const run = this.lock.then(go, go);
    this.lock = run.catch(() => undefined);
    return run;
  }

  // ---------------------------------------------------------------- guards

  ensureUsable(kind: 'read' | 'act'): void {
    if (this.state === 'active' && Date.now() > this.expiresAt) {
      void this.close('expired');
    }
    switch (this.state) {
      case 'active':
        break;
      case 'paused':
        if (kind === 'act') throw new AbrError('SESSION_PAUSED', 'An operator paused this session; actions are blocked until it is resumed', { recoverable: true });
        break;
      case 'crashed':
        throw new AbrError('BROWSER_DISCONNECTED', 'The browser process crashed or disconnected', {
          recoverable: true,
          hint: 'Call browser_session_recover to relaunch; existing evidence is preserved. Do not assume earlier page state survived.',
        });
      default:
        throw new AbrError('SESSION_NOT_ACTIVE', `Session is ${this.state}`, { recoverable: false });
    }
    if (kind === 'act' && this.actionsCount >= this.policy.config.max_actions) {
      throw new AbrError('ACTION_BUDGET_EXCEEDED', `Action budget of ${this.policy.config.max_actions} exhausted`);
    }
  }

  // ---------------------------------------------------------------- tabs

  activeTab(): TabState {
    const t = this.tabs.get(this.activeTabId);
    if (t && !t.closed) return t;
    const first = [...this.tabs.values()].find((x) => !x.closed);
    if (!first) throw new AbrError('NO_TAB', 'Session has no open tab; open one with browser_tabs {op:"new"}');
    this.activeTabId = first.id;
    return first;
  }

  getTab(tabId?: string): TabState {
    if (!tabId) return this.activeTab();
    const t = this.tabs.get(tabId);
    if (!t || t.closed) throw new AbrError('TAB_NOT_FOUND', `No open tab ${tabId} in this session`);
    return t;
  }

  findTabByPage(page: Page): TabState | undefined {
    return [...this.tabs.values()].find((t) => t.page === page);
  }

  frameId(tab: TabState, frame: Frame): string {
    if (frame === tab.page.mainFrame()) return 'main';
    let id = tab.frameIds.get(frame);
    if (!id) {
      id = `f${++tab.frameCounter}`;
      tab.frameIds.set(frame, id);
    }
    return id;
  }

  frameById(tab: TabState, id: string): Frame | undefined {
    if (id === 'main') return tab.page.mainFrame();
    for (const f of tab.page.frames()) if (tab.frameIds.get(f) === id) return f;
    return undefined;
  }

  async registerTab(page: Page): Promise<TabState> {
    const existing = this.findTabByPage(page);
    if (existing) {
      await existing.ready;
      return existing;
    }
    const open = [...this.tabs.values()].filter((t) => !t.closed).length;
    const tab: TabState = {
      id: shortId('tab'),
      page,
      created_at: nowIso(),
      revision: 0,
      refBase: 1,
      refs: new Map(),
      frameIds: new Map(),
      frameCounter: 0,
      screenshots: new Map(),
      crashed: false,
      closed: false,
      lastUrl: page.url(),
    };
    this.tabs.set(tab.id, tab);
    if (!this.activeTabId) this.activeTabId = tab.id;
    tab.ready = this.setupTab(tab, open);
    await tab.ready;
    return tab;
  }

  private async setupTab(tab: TabState, open: number): Promise<void> {
    const page = tab.page;
    const opener = await page.opener().catch(() => null);
    if (opener) tab.opener_tab_id = this.findTabByPage(opener)?.id;
    if (open >= this.policy.config.max_tabs) {
      this.timeline.append('policy_block', { reason: `tab limit ${this.policy.config.max_tabs} reached; new tab closed` }, { tab_id: tab.id });
      tab.closed = true;
      tab.closedByAgent = true;
      await page.close().catch(() => undefined);
      return;
    }
    page.setDefaultTimeout(this.policy.config.action_timeout_ms);
    page.setDefaultNavigationTimeout(this.policy.config.navigation_timeout_ms);
    this.wirePage(tab);
    if (this.browser.engine === 'chromium') {
      try {
        tab.cdp = await CdpPageAdapter.attach(this.context, page, {
          onLog: (e) => {
            if (e.source === 'console-api') return;
            this.pushConsole({ tab_id: tab.id, source: 'browser_log', level: e.level, text: `[${e.source}] ${this.redactor.text(truncate(e.text, 2000))}`, location: e.url ? this.redactor.url(e.url) : undefined });
          },
          // Playwright's route handler never sees redirect hops; the CDP Fetch interceptor does.
          redirectGuard: async (url, resourceType) => (browserGuardsDisabled() ? { allowed: true, reason: 'test hook: browser guards disabled' } : this.policy.origin.check(url, resourceType === 'Document' ? 'navigation' : 'subresource')),
          proxyAuth: { origin: this.egress.serverUrl, username: this.egress.username, password: this.egress.password },
          onRedirectBlocked: (url, reason) => {
            this.redirectBlocks.set(url, `redirect to ${this.redactor.url(url)} blocked: ${reason}`);
            if (this.redirectBlocks.size > 200) this.redirectBlocks.delete(this.redirectBlocks.keys().next().value!);
            this.timeline.append('policy_block', { url: this.redactor.url(url), kind: 'redirect', reason, redirected: true }, { tab_id: tab.id, action_id: this.currentActionId });
          },
          onInitiator: (url, method, stack) => {
            const redacted = this.redactor.url(url);
            for (let i = this.network.length - 1; i >= 0 && i > this.network.length - 60; i--) {
              const r = this.network[i];
              if (r.initiator || r.method !== method || r.url !== redacted) continue;
              r.initiator = stack;
              return;
            }
            // The protocol event can come before Playwright's.
            this.initiators.push({ url: redacted, method, stack });
            if (this.initiators.length > 100) this.initiators.shift();
          },
          onServerEvent: (url, data) => this.pushMessage('sse', 'received', url, data),
          onLifecycle: (e) => {
            if (['DOMContentLoaded', 'load', 'networkIdle', 'firstContentfulPaint', 'firstMeaningfulPaint', 'init'].includes(e.name)) {
              this.lifecycle.push({ tab_id: tab.id, name: e.name, frame: e.frame_id, seq: this.timeline.seq });
              if (this.lifecycle.length > MAX_RECORDS) this.lifecycle.splice(0, 500);
            }
          },
        });
      } catch (e) {
        logger.warn('cdp attach failed', { error: (e as Error).message });
      }
    }
    this.timeline.append(tab.opener_tab_id ? 'popup_opened' : 'tab_opened', { url: page.url(), opener_tab_id: tab.opener_tab_id }, { tab_id: tab.id });
  }

  private wirePage(tab: TabState): void {
    const page = tab.page;
    page.on('console', (msg: ConsoleMessage) => {
      const loc = msg.location();
      this.pushConsole({
        tab_id: tab.id,
        source: 'console',
        level: msg.type(),
        text: this.redactor.text(truncate(msg.text(), 2000)),
        location: loc.url ? `${this.redactor.url(loc.url)}:${loc.lineNumber}:${loc.columnNumber}` : undefined,
      });
    });
    page.on('pageerror', (err: Error) => {
      this.pushConsole({
        tab_id: tab.id,
        source: 'page_error',
        level: 'error',
        text: this.redactor.text(truncate(`${err.name}: ${err.message}`, 2000)),
        stack: this.redactor.text(truncate(err.stack, 3000)),
      });
    });
    page.on('request', (req) => this.onRequest(tab, req));
    page.on('response', (res) => {
      const rec = this.byRequest.get(res.request());
      if (!rec) return;
      rec.status = res.status();
      rec.status_text = res.statusText();
      rec.ok = res.ok();
      rec.from_service_worker = res.fromServiceWorker();
      const headers = res.headers();
      if (headers['x-abr-blocked'] && res.status() === 403) {
        // A 403 synthesised by the egress proxy: the destination was never contacted.
        let reason = headers['x-abr-blocked'];
        try {
          reason = decodeURIComponent(reason);
        } catch {
          /* keep raw */
        }
        rec.blocked_by_policy = `egress proxy: ${reason}`;
        this.blockedRequests.set(res.request(), rec.blocked_by_policy);
      }
      rec.mime = headers['content-type'];
      rec.response_headers = this.policy.config.allow_sensitive_data ? headers : this.redactor.headers(headers);
    });
    page.on('requestfinished', (req) => void this.onRequestDone(req, undefined));
    page.on('requestfailed', (req) => void this.onRequestDone(req, req.failure()?.errorText ?? 'failed'));
    page.on('dialog', (d: Dialog) => void this.onDialog(tab, d));
    page.on('download', (dl: Download) => void this.onDownload(tab, dl));
    page.on('framenavigated', (frame: Frame) => {
      if (frame === page.mainFrame()) {
        tab.lastUrl = frame.url();
        tab.revision++;
        this.timeline.append('navigation', { url: this.redactor.url(frame.url()) }, { tab_id: tab.id, action_id: this.currentActionId });
        // chrome-error:// is the browser's own page for a failed/blocked navigation: nothing loaded.
        const d = frame.url().startsWith('chrome-error://') || browserGuardsDisabled() ? undefined : this.policy.origin.checkSync(frame.url(), 'navigation');
        if (d && !d.allowed) {
          this.timeline.append('policy_violation', { url: this.redactor.url(frame.url()), reason: d.reason, response: 'navigated to about:blank' }, { tab_id: tab.id });
          tab.correction = page
            .goto('about:blank')
            .then(() => undefined, () => undefined)
            .finally(() => {
              tab.correction = undefined;
            });
        }
      }
    });
    page.on('crash', () => {
      tab.crashed = true;
      this.timeline.append('tab_crashed', { url: tab.lastUrl }, { tab_id: tab.id });
    });
    page.on('close', () => {
      tab.closed = true;
      this.timeline.append('tab_closed', {}, { tab_id: tab.id });
      if (this.activeTabId === tab.id) {
        const next = [...this.tabs.values()].find((t) => !t.closed);
        this.activeTabId = next?.id ?? '';
      }
    });
  }

  // ---------------------------------------------------------------- network

  private async onRoute(route: Route): Promise<void> {
    const req = route.request();
    if (browserGuardsDisabled()) {
      await route.fallback().catch(() => undefined);
      return;
    }
    const kind = req.isNavigationRequest() ? 'navigation' : 'subresource';
    let decision;
    try {
      // A public page must not reach services on this machine, even when local apps are allowed.
      const from = kind === 'subresource' && this.policy.isLocalApp(req.url()) ? topUrl(req) : undefined;
      if (from && /^https?:/.test(from) && !isLoopbackUrl(from)) decision = { allowed: false, reason: 'a public page may not call an app on this machine' };
      else
        decision =
          String((await req.allHeaders().catch(() => req.headers()))['service-worker'] ?? '').toLowerCase() === 'script'
            ? { allowed: false, reason: 'service worker registration is not allowed' }
            : await this.policy.origin.check(req.url(), kind);
    } catch (e) {
      decision = { allowed: false, reason: `policy check failed: ${(e as Error).message}` };
    }
    if (!decision.allowed) {
      this.blockedRequests.set(req, decision.reason);
      this.timeline.append('policy_block', { url: this.redactor.url(req.url()), kind, reason: decision.reason, redirected: !!req.redirectedFrom() }, { action_id: this.currentActionId });
      await route.abort('blockedbyclient').catch(() => undefined);
      return;
    }
    const held = this.writeGuardCheck(req.method(), req.url(), req.resourceType());
    if (held) {
      this.blockedRequests.set(req, held.reason);
      // A held form POST is a navigation: aborting it would leave the frame on an error page and
      // lose the form. A synthetic 204 answers it in the browser (a 204 never replaces the current
      // document), so the page stays as it was and nothing reaches the server.
      if (req.isNavigationRequest()) await route.fulfill({ status: 204, headers: { 'x-abr-write-held': '1' }, body: '' }).catch(() => route.abort('blockedbyclient').catch(() => undefined));
      else await route.abort('blockedbyclient').catch(() => undefined);
      return;
    }
    const prop = this.opts.trace_propagation_origins;
    if (prop?.length) {
      const o = canonicalOrigin(req.url());
      if (o && prop.includes(o)) {
        // Correlate backend spans/logs with the agent action that caused the request.
        await route.fallback({ headers: { ...req.headers(), traceparent: traceparentFor(this.id, this.currentActionId) } }).catch(() => undefined);
        return;
      }
    }
    await route.fallback().catch(() => undefined);
  }

  get writeGuardMode(): WriteGuardMode {
    return this.opts.write_guard ?? 'actions';
  }

  /**
   * Decide whether a request is a write that must be held. Returns the held record (already logged)
   * or undefined to let it through. Writes to operator test origins are never held here: there the
   * label classification and the permission level govern, as before.
   */
  writeGuardCheck(method: string, url: string, resourceType: string): HeldWrite | undefined {
    const mode = this.writeGuardMode;
    if (mode === 'off') return undefined;
    const m = method.toUpperCase();
    if (SAFE_METHODS.has(m)) return undefined;
    if (this.policy.isTestOrigin(url)) return undefined;
    const g = this.actionGuard;
    if (g?.approved) return undefined;
    if (!g && mode !== 'strict') return undefined;
    const rec: HeldWrite = {
      method: m,
      url: this.redactor.url(url),
      resource_type: resourceType,
      reason: g
        ? `${m} to ${canonicalOrigin(url) ?? 'unknown origin'} during an agent action without human approval (not an operator test origin)`
        : `${m} to ${canonicalOrigin(url) ?? 'unknown origin'} outside any approved action (write_guard "strict")`,
    };
    if (g) g.held.push(rec);
    else {
      this.unattributedWrites.push(rec);
      if (this.unattributedWrites.length > 200) this.unattributedWrites.splice(0, 50);
    }
    this.timeline.append('write_blocked', { ...rec, layer: 'write_guard' }, { action_id: g?.action_id });
    return rec;
  }

  /** Returns when the decision is made: until then the page's socket is not open, so nothing it sends is lost. */
  private async onWebSocket(ws: WebSocketRoute): Promise<void> {
    const url = ws.url();
    if (browserGuardsDisabled()) {
      ws.connectToServer();
      return;
    }
    await this.policy.origin.check(url, 'subresource').then((d) => {
      if (!d.allowed) {
        this.timeline.append('policy_block', { url: this.redactor.url(url), kind: 'websocket', reason: d.reason });
        void ws.close({ code: 1008, reason: 'blocked by policy' }).catch(() => undefined);
      } else {
        const server = ws.connectToServer();
        // Forwarded by hand so that both directions can be recorded.
        ws.onMessage((m) => {
          this.pushMessage('websocket', 'sent', url, m);
          server.send(m);
        });
        server.onMessage((m) => {
          this.pushMessage('websocket', 'received', url, m);
          ws.send(m);
        });
      }
    });
  }

  private pushMessage(channel: MessageRecord['channel'], direction: MessageRecord['direction'], url: string, data: string | Buffer): void {
    const text = typeof data === 'string' ? this.redactor.body(truncate(data, 4000), 'application/json') : `(${data.length} bytes)`;
    this.messages.push({ seq: this.timeline.seq, ts: nowIso(), channel, direction, url: this.redactor.url(url), data: text, action_id: this.currentActionId });
    if (this.messages.length > MAX_RECORDS) this.messages.splice(0, 500);
  }

  private onRequest(tab: TabState, req: Request): void {
    // An event stream never finishes: it must not keep every later action waiting.
    if (req.resourceType() !== 'eventsource') this.inflight++;
    const frame = req.frame?.();
    const rec: NetworkRecord = {
      request_id: shortId('req'),
      n: ++this.requestCount,
      seq: this.timeline.seq,
      tab_id: tab.id,
      frame_url: frame && frame !== tab.page.mainFrame() ? this.redactor.url(frame.url()) : undefined,
      method: req.method(),
      url: this.redactor.url(req.url()),
      resource_type: req.resourceType(),
      is_navigation: req.isNavigationRequest(),
      started_at: nowIso(),
      action_id: this.currentActionId,
      finished: false,
      redirected_from: req.redirectedFrom() ? this.redactor.url(req.redirectedFrom()!.url()) : undefined,
    };
    const headers = req.headers();
    rec.request_headers = this.policy.config.allow_sensitive_data ? headers : this.redactor.headers(headers);
    const post = req.postData();
    if (post) rec.request_body = truncate(this.redactor.body(post, headers['content-type']), 8000);
    const early = this.initiators.findIndex((i) => i.url === rec.url && i.method === rec.method);
    if (early >= 0) rec.initiator = this.initiators.splice(early, 1)[0].stack;
    this.byRequest.set(req, rec);
    this.network.push(rec);
    if (this.network.length > MAX_RECORDS) this.network.splice(0, 500);
  }

  private async onRequestDone(req: Request, failure: string | undefined): Promise<void> {
    if (req.resourceType() !== 'eventsource') this.inflight = Math.max(0, this.inflight - 1);
    const rec = this.byRequest.get(req);
    if (!rec) return;
    rec.finished = true;
    const blocked = this.blockedRequests.get(req) ?? (failure && /BLOCKED_BY_CLIENT/.test(failure) ? this.redirectBlocks.get(req.url()) : undefined);
    if (blocked) rec.blocked_by_policy = blocked;
    if (failure) {
      let cause: string | undefined;
      if (!blocked) {
        try {
          const u = new URL(rec.url);
          cause = this.egress.upstreamError(`${u.hostname.replace(/^\[|\]$/g, '')}:${u.port || (u.protocol === 'https:' ? 443 : 80)}`);
        } catch {
          /* not a URL */
        }
      }
      rec.failure = blocked ? `blocked by policy: ${blocked}` : cause ? `${failure} (destination unreachable: ${cause.trim()})` : failure;
      this.timeline.append('request_failed', { request_id: rec.request_id, url: rec.url, failure: rec.failure, resource_type: rec.resource_type }, { tab_id: rec.tab_id, action_id: rec.action_id });
    } else if (rec.status && rec.status >= 400) {
      this.timeline.append('http_error', { request_id: rec.request_id, url: rec.url, status: rec.status, method: rec.method }, { tab_id: rec.tab_id, action_id: rec.action_id });
    }
    try {
      const t = req.timing();
      const span = (a: number, b: number) => (a >= 0 && b >= 0 ? Math.round(b - a) : undefined);
      rec.timing = {
        dns_ms: span(t.domainLookupStart, t.domainLookupEnd),
        connect_ms: span(t.connectStart, t.connectEnd),
        ttfb_ms: span(t.requestStart, t.responseStart),
        total_ms: t.responseEnd >= 0 ? Math.round(t.responseEnd) : undefined,
      };
    } catch {
      /* timing unavailable */
    }
    if (!failure && (rec.resource_type === 'xhr' || rec.resource_type === 'fetch')) {
      try {
        const res = await req.response();
        if (res) {
          const ct = res.headers()['content-type'] ?? '';
          const buf = await res.body();
          rec.response_bytes = buf.length;
          if (TEXTUAL.test(ct)) {
            const text = buf.subarray(0, BODY_CAPTURE_LIMIT).toString('utf8');
            rec.response_body = this.policy.config.allow_sensitive_data ? text : this.redactor.body(text, ct);
            if (buf.length > BODY_CAPTURE_LIMIT) rec.body_note = `truncated to ${BODY_CAPTURE_LIMIT} bytes`;
          } else {
            rec.body_note = `non-text body (${ct || 'unknown type'}) not captured`;
          }
        }
      } catch (e) {
        rec.body_note = `body unavailable: ${(e as Error).message.split('\n')[0]}`;
      }
    }
    rec.complete = true;
  }

  /** Wait until no requests have been in flight for `quietMs`, bounded by `maxMs`. */
  async settle(maxMs = 1500, quietMs = 250): Promise<boolean> {
    const end = Date.now() + maxMs;
    let quietSince = this.inflight === 0 ? Date.now() : 0;
    while (Date.now() < end) {
      if (this.inflight === 0) {
        if (!quietSince) quietSince = Date.now();
        if (Date.now() - quietSince >= quietMs) return true;
      } else quietSince = 0;
      await sleep(40);
    }
    return this.inflight === 0;
  }

  /**
   * Wait for what one action started: its own requests, bodies included, then a short quiet moment.
   * Requests that were already running (polling, streams) are not waited for.
   */
  async settleAction(actionId: string, opts: { maxMs?: number; idleMs?: number; quietMs?: number } = {}): Promise<{ pending: NetworkRecord[] }> {
    const start = Date.now();
    let changed = start;
    let last = '';
    for (;;) {
      const own = this.network.filter((r) => r.action_id === actionId && ['xhr', 'fetch', 'document'].includes(r.resource_type));
      const pending = own.filter((r) => !r.complete);
      const sig = `${own.length}/${pending.length}/${this.messages.length}`;
      const now = Date.now();
      if (sig !== last) {
        last = sig;
        changed = now;
      }
      // Nothing seen yet: allow for a debounce. Something finished: only the re-render is left.
      const need = own.length ? (opts.quietMs ?? 160) : (opts.idleMs ?? 350);
      if ((!pending.length && now - changed >= need) || now - start > (opts.maxMs ?? 10_000)) return { pending };
      await sleep(25);
    }
  }

  // ---------------------------------------------------------------- console / dialogs / downloads

  private pushConsole(r: Omit<ConsoleRecord, 'seq' | 'ts' | 'action_id'>): void {
    const rec: ConsoleRecord = { ...r, seq: this.timeline.seq, ts: nowIso(), action_id: this.currentActionId };
    this.consoleLog.push(rec);
    if (this.consoleLog.length > MAX_RECORDS) this.consoleLog.splice(0, 500);
    if (r.source === 'page_error') this.timeline.append('page_error', { message: r.text }, { tab_id: r.tab_id, action_id: this.currentActionId });
    else if (r.level === 'error') this.timeline.append('console_error', { text: truncate(r.text, 300), source: r.source }, { tab_id: r.tab_id, action_id: this.currentActionId });
  }

  private async onDialog(tab: TabState, d: Dialog): Promise<void> {
    const armed = tab.armedDialog;
    tab.armedDialog = undefined;
    let accept: boolean;
    let by: string;
    if (armed) {
      accept = armed.accept;
      by = 'armed by agent';
      // Accepting a confirm/prompt is the real side effect when a generic button ("OK") opens it.
      // Classify the dialog's own text; if it raises the action's risk beyond what the session
      // allows, or to "external" without a consumed approval, decline instead.
      const g = this.actionGuard;
      if (accept && d.type() !== 'alert' && !g?.approved && !this.policy.isLocalApp(tab.page.url())) {
        const testScope = this.policy.config.side_effect_policy === 'test-data-only' && this.policy.isTestOrigin(tab.page.url());
        const r = classifyRisk({ action: 'click', labels: [d.message()], side_effect_policy: testScope ? 'test-data-only' : 'real-world' });
        const raises = riskRank(r.risk) > riskRank(g?.risk ?? 'interaction');
        if (raises && (!this.policy.allows(r.risk) || r.risk === 'external')) {
          accept = false;
          by = `risk policy: dialog text classified "${r.risk}" (${r.reasons.join('; ')})`;
          if (g) g.refusedDialog = { message: this.redactor.text(truncate(d.message(), 300)), risk: r.risk, reasons: r.reasons };
        }
      }
    } else {
      // Safe defaults: acknowledge alerts, decline confirms/prompts, allow leaving the page.
      accept = d.type() === 'alert' || d.type() === 'beforeunload';
      by = 'default policy';
    }
    try {
      if (accept) await d.accept(armed?.prompt_text);
      else await d.dismiss();
    } catch {
      /* page went away */
    }
    this.timeline.append(
      'dialog',
      { type: d.type(), message: this.redactor.text(truncate(d.message(), 500)), handled: accept ? 'accepted' : 'dismissed', by, untrusted_page_content: true },
      { tab_id: tab.id, action_id: this.currentActionId },
    );
  }

  private async onDownload(tab: TabState, dl: Download): Promise<void> {
    const actionId = this.currentActionId;
    const safe = basename(dl.suggestedFilename()).replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 120) || 'download.bin';
    const path = join(this.dirs.downloads, `${shortId('dl')}_${safe}`);
    try {
      await dl.saveAs(path);
      const size = statSync(path).size;
      if (size > this.policy.config.max_download_bytes) {
        unlinkSync(path);
        this.timeline.append('download', { filename: safe, error: `exceeds max_download_bytes (${size})` }, { tab_id: tab.id, action_id: actionId });
        return;
      }
      const meta = this.artifacts.put(readFileSync(path), {
        kind: 'download',
        mime: 'application/octet-stream',
        tab_id: tab.id,
        action_id: actionId,
        url: this.redactor.url(dl.url()),
        description: `Downloaded file ${safe} (stored, never executed)`,
      });
      this.addEvidence({ source: 'download', kind: 'download', action_id: actionId, tab_id: tab.id, artifact_id: meta.artifact_id, sha256: meta.sha256, summary: `download ${safe} (${size} bytes)` });
      this.timeline.append('download', { filename: safe, bytes: size, artifact_id: meta.artifact_id, sha256: meta.sha256 }, { tab_id: tab.id, action_id: actionId });
    } catch (e) {
      this.timeline.append('download', { filename: safe, error: (e as Error).message.split('\n')[0] }, { tab_id: tab.id, action_id: actionId });
    }
  }

  // ---------------------------------------------------------------- evidence helpers

  addEvidence(item: Omit<EvidenceItem, 'evidence_id' | 'session_id' | 'task_id' | 'seq' | 'captured_at'>): EvidenceItem {
    const ev: EvidenceItem = { evidence_id: newId('ev'), session_id: this.id, task_id: this.taskId, seq: this.timeline.seq, captured_at: nowIso(), ...item };
    this.evidence.push(ev);
    return ev;
  }

  async layoutSignature(tab: TabState): Promise<string> {
    return (await tab.page.evaluate(pageFn('layoutSignature') as () => string)) as string;
  }

  async pageState(tab: TabState): Promise<Record<string, unknown>> {
    return (await tab.page.evaluate(pageFn('pageState') as () => Record<string, unknown>)) as Record<string, unknown>;
  }

  /** Capture a screenshot as an immutable artifact. Sensitive fields (SENSITIVE_MASK_SELECTORS) are masked. */
  async screenshot(
    tab: TabState,
    opts: { kind: 'viewport' | 'full_page' | 'element'; element?: import('playwright').ElementHandle | import('playwright').Locator; action_id?: string; observation_id?: string; mask_selectors?: string[] },
  ): Promise<ArtifactMeta> {
    const page = tab.page;
    const mask = [page.locator(SENSITIVE_MASK_SELECTORS), ...(opts.mask_selectors ?? []).map((s) => page.locator(s))];
    let buf: Buffer;
    if (opts.kind === 'element' && opts.element) {
      buf = await opts.element.screenshot({ mask, timeout: this.policy.config.action_timeout_ms });
    } else {
      buf = await page.screenshot({ fullPage: opts.kind === 'full_page', mask, timeout: this.policy.config.action_timeout_ms });
    }
    const st = (await this.pageState(tab).catch(() => ({}))) as { scroll_x?: number; scroll_y?: number; viewport?: { width: number; height: number; device_scale_factor: number } };
    const sig = await this.layoutSignature(tab).catch(() => '');
    const meta = this.artifacts.put(buf, {
      kind: `screenshot_${opts.kind}`,
      mime: 'image/png',
      tab_id: tab.id,
      url: this.redactor.url(page.url()),
      action_id: opts.action_id,
      observation_id: opts.observation_id,
      redaction: ['sensitive_fields_masked', ...(opts.mask_selectors?.length ? ['custom_mask'] : [])],
      visual:
        opts.kind === 'viewport'
          ? {
              scroll_x: st.scroll_x ?? 0,
              scroll_y: st.scroll_y ?? 0,
              viewport_width: st.viewport?.width ?? 0,
              viewport_height: st.viewport?.height ?? 0,
              device_scale_factor: st.viewport?.device_scale_factor ?? 1,
              layout_signature: sig,
              url: page.url(),
            }
          : undefined,
    });
    if (opts.kind === 'viewport') {
      tab.screenshots.set(meta.artifact_id, {
        artifact_id: meta.artifact_id,
        tab_id: tab.id,
        url: page.url(),
        layout_signature: sig,
        scroll_x: st.scroll_x ?? 0,
        scroll_y: st.scroll_y ?? 0,
        viewport_width: st.viewport?.width ?? 0,
        viewport_height: st.viewport?.height ?? 0,
        captured_at: Date.now(),
      });
    }
    this.addEvidence({ source: 'screenshot', kind: meta.kind, action_id: opts.action_id, observation_id: opts.observation_id, tab_id: tab.id, url: meta.url, artifact_id: meta.artifact_id, sha256: meta.sha256, redaction: { applied: true, rules: meta.redaction ?? [] }, summary: `${opts.kind} screenshot of ${meta.url}` });
    return meta;
  }

  summary(): Record<string, unknown> {
    let tabs: unknown[] = [];
    try {
      tabs = [...this.tabs.values()]
        .filter((t) => !t.closed)
        .map((t) => ({ tab_id: t.id, url: this.redactor.url(t.page.url()), active: t.id === this.activeTabId, opener_tab_id: t.opener_tab_id, crashed: t.crashed || undefined }));
    } catch {
      /* browser gone */
    }
    return {
      session_id: this.id,
      task_id: this.taskId,
      label: this.label,
      state: this.state,
      created_at: this.createdAt,
      expires_at: new Date(this.expiresAt).toISOString(),
      permission_level: this.policy.config.level,
      allowed_origins: this.policy.config.allowed_origins,
      private_origins: this.policy.config.private_origins,
      test_origins: this.policy.config.test_origins,
      side_effect_policy: this.policy.config.side_effect_policy,
      network_policy: this.opts.network_layers,
      egress: { enforced_by: 'per-session proxy', ...this.egress.stats },
      chromium_sandbox: !!this.opts.chromium_sandbox,
      write_guard: { mode: this.writeGuardMode, unattributed_blocked: this.unattributedWrites.length },
      artifacts_encrypted: this.artifacts.encrypted,
      tabs,
      active_tab_id: this.activeTabId,
      counters: {
        actions: this.actionsCount,
        actions_remaining: this.policy.config.max_actions - this.actionsCount,
        observations: this.observationsCount,
        requests: this.network.length,
        failed_requests: this.network.filter((r) => r.failure || (r.status ?? 0) >= 400).length,
        console_errors: this.consoleLog.filter((c) => c.level === 'error' && c.source === 'console').length,
        page_errors: this.consoleLog.filter((c) => c.source === 'page_error').length,
        artifacts: this.artifacts.list().length,
        artifact_bytes: this.artifacts.bytesUsed,
        events: this.timeline.seq,
      },
      pending_approvals: this.approvals.list({ session_id: this.id, status: 'pending' }).map((a) => ({ approval_id: a.approval_id, summary: a.summary })),
    };
  }
}

/** URL of the page a request was made for. */
function topUrl(req: Request): string | undefined {
  try {
    let f: Frame | null = req.frame();
    while (f?.parentFrame()) f = f.parentFrame();
    return f?.url();
  } catch {
    return undefined;
  }
}
