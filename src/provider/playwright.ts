import type { BrowserContextOptions } from 'playwright';
import type { BrowserCapabilities } from '../contracts/types.js';
import { AbrError } from '../contracts/types.js';
import { shortId } from '../util/ids.js';
import { chromiumPath, playwright } from './load.js';
import type { BrowserHandle, BrowserProvider, ConnectOptions, ContextHandle, EngineName, LaunchOptions } from './types.js';

const ENGINES: EngineName[] = ['chromium', 'firefox', 'webkit'];

/** Capabilities that work through Playwright on every engine. */
const BASE_CAPABILITIES = [
  'navigation',
  'tabs',
  'frames',
  'semantic_locators',
  'element_inventory',
  'accessibility_snapshot',
  'screenshots',
  'input_actions',
  'coordinate_actions',
  'dialogs',
  'downloads',
  'uploads',
  'network_events',
  'console_events',
  'page_errors',
  'storage_inspection',
  'viewport_emulation',
  'color_scheme_emulation',
  'geolocation_emulation',
  'offline_emulation',
  'playwright_trace',
  'origin_policy_enforcement',
];

/** Capabilities that need the CDP diagnostics adapter (Chromium only). */
const CDP_CAPABILITIES = [
  'browser_log_entries',
  'lifecycle_events',
  'performance_metrics',
  'performance_trace',
  'cpu_throttling',
  'network_throttling',
  'runtime_mobile_emulation',
  'timezone_emulation',
];

/**
 * Chromium flags that keep traffic inside the egress proxy (docs/security-model.md):
 *  - WebRTC may only use proxied transports (no direct UDP, no local IP discovery);
 *  - the browser resolves no hostnames itself: everything goes to the per-context proxy, which
 *    resolves and validates. 127.0.0.1 stays resolvable so the proxy itself can be reached.
 */
export const CHROMIUM_HARDENING_ARGS = [
  '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
  '--webrtc-ip-handling-policy=disable_non_proxied_udp',
  '--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1',
  '--disable-quic',
  '--disable-background-networking',
];

export class PlaywrightProvider implements BrowserProvider {
  readonly name = 'playwright';

  async launch(options: LaunchOptions): Promise<BrowserHandle> {
    if (!ENGINES.includes(options.engine)) throw new AbrError('UNSUPPORTED_ENGINE', `Unknown engine ${options.engine}`);
    const pw = await playwright();
    const executablePath = options.engine === 'chromium' ? await chromiumPath(pw) : undefined;
    try {
      // Playwright launches Chromium with --remote-debugging-pipe: no TCP debugging port is exposed.
      const browser = await pw[options.engine].launch({
        headless: options.headless,
        args: [...(options.engine === 'chromium' ? CHROMIUM_HARDENING_ARGS : []), ...(options.args ?? [])],
        // Playwright's default is chromiumSandbox:false (adds --no-sandbox). ABR passes the server's
        // setting explicitly; production profiles require true (see src/isolation/).
        chromiumSandbox: options.chromiumSandbox ?? false,
        executablePath,
        downloadsPath: options.downloadsPath,
        // Never inherit proxy credentials or env proxies from the host implicitly.
        proxy: undefined,
      });
      return { id: shortId('brw'), engine: options.engine, browser, version: browser.version(), launched: true, headless: options.headless };
    } catch (e) {
      const msg = (e as Error).message.split('\n')[0];
      throw new AbrError('BROWSER_LAUNCH_FAILED', `Could not launch ${options.engine}: ${msg}`, {
        recoverable: false,
        hint: options.engine === 'chromium' ? 'Run: npx playwright install chromium (or set ABR_BROWSER to an installed Chrome or Chromium).' : `${options.engine} is not installed in this environment; use engine "chromium".`,
      });
    }
  }

  async connect(options: ConnectOptions): Promise<BrowserHandle> {
    if (options.engine !== 'chromium') throw new AbrError('UNSUPPORTED', 'connect is only implemented for Chromium over CDP');
    const browser = await (await playwright()).chromium.connectOverCDP(options.endpoint);
    return { id: shortId('brw'), engine: 'chromium', browser, version: browser.version(), launched: false, headless: false };
  }

  async createContext(browser: BrowserHandle, options: BrowserContextOptions): Promise<ContextHandle> {
    const context = await browser.browser.newContext(options);
    return { browser, context };
  }

  async listCapabilities(handle: BrowserHandle): Promise<BrowserCapabilities> {
    const unsupported: BrowserCapabilities['unsupported'] = [
      { capability: 'persistent_profiles', reason: 'v0.1 sessions are always ephemeral (ADR 0001)' },
      { capability: 'llm_semantic_actions', reason: 'by design the runtime hosts no model; use browser_find + browser_act' },
      { capability: 'task_local_scripting', reason: 'not implemented; use browser_batch' },
      { capability: 'closed_shadow_dom', reason: 'closed shadow roots are not reachable by any automation API' },
    ];
    const supported = [...BASE_CAPABILITIES];
    const adapters = ['playwright'];
    if (handle.engine === 'chromium') {
      supported.push(...CDP_CAPABILITIES, 'cross_origin_iframes');
      adapters.push('cdp');
    } else {
      for (const c of CDP_CAPABILITIES) unsupported.push({ capability: c, reason: `requires CDP; not available on ${handle.engine}` });
    }
    unsupported.push({ capability: 'webdriver_bidi', reason: 'adapter not implemented (future, see docs/architecture.md)' });
    const verification: BrowserCapabilities['verification'] =
      handle.engine === 'chromium'
        ? {
            security_suite: 'verified',
            layers: ['egress_proxy', 'route_layer', 'cdp_redirect_guard', 'chromium_hardening_flags', 'service_worker_guard', 'write_guard'],
            note: 'tests/security runs against Chromium: network boundary, redirects, workers, popups, WebSockets, service workers, write guard. See docs/capability-matrix.md.',
          }
        : {
            security_suite: 'not_tested',
            layers: ['egress_proxy', 'route_layer', 'service_worker_guard', 'write_guard'],
            note: `The security suite has not been run on ${handle.engine}. The CDP redirect guard and Chromium hardening flags do not exist here; the egress proxy is the only layer that also covers DNS/WebRTC behaviour, and it is unverified on this engine.`,
          };
    if (handle.engine !== 'chromium') unsupported.push({ capability: 'cdp_redirect_guard', reason: 'needs CDP (Chromium only)' });
    return {
      verification,
      engine: handle.engine,
      version: handle.version,
      provider: this.name,
      adapters,
      supported,
      unsupported,
      mode: { location: 'local', headless: handle.headless, profile: 'ephemeral' },
    };
  }

  async closeContext(ctx: ContextHandle): Promise<void> {
    await ctx.context.close().catch(() => undefined);
  }

  async closeBrowser(handle: BrowserHandle): Promise<void> {
    await handle.browser.close().catch(() => undefined);
  }
}

/** Try launching each engine once to report what is really installed (spec §12.4: verify, don't assume). */
export async function probeEngines(): Promise<Record<EngineName, { available: boolean; version?: string; error?: string }>> {
  const pw = await playwright();
  const out = {} as Record<EngineName, { available: boolean; version?: string; error?: string }>;
  for (const name of ENGINES) {
    try {
      const b = await pw[name].launch({ headless: true, timeout: 15_000, executablePath: name === 'chromium' ? await chromiumPath(pw) : undefined });
      out[name] = { available: true, version: b.version() };
      await b.close();
    } catch (e) {
      out[name] = { available: false, error: (e as Error).message.split('\n')[0].slice(0, 200) };
    }
  }
  return out;
}
