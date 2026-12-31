import type { BrowserContext, CDPSession, Page } from 'playwright';
import { AbrError } from '../contracts/types.js';

/**
 * Chromium-only diagnostics adapter (spec §4.3 F). Every CDP method the runtime may call is on this
 * reviewed allow-list. The model never gets raw CDP access; it calls typed methods below.
 */
export const CDP_ALLOWLIST = new Set([
  'Log.enable',
  'Page.enable',
  'Page.setLifecycleEventsEnabled',
  'Performance.enable',
  'Performance.getMetrics',
  'Network.enable',
  'Network.emulateNetworkConditions',
  'Network.setUserAgentOverride',
  'Emulation.setCPUThrottlingRate',
  'Emulation.setDeviceMetricsOverride',
  'Emulation.clearDeviceMetricsOverride',
  'Emulation.setTouchEmulationEnabled',
  'Emulation.setEmitTouchEventsForMouse',
  'Emulation.setTimezoneOverride',
  'Emulation.setUserAgentOverride',
  // Redirect-hop policy enforcement (runtime-internal; never exposed to the model).
  'Fetch.enable',
  'Fetch.continueRequest',
  'Fetch.failRequest',
]);

/** Test-only: allowed when ABR_ENABLE_TEST_HOOKS=1 so the crash-recovery path can be exercised for real. */
const TEST_HOOKS = new Set(['Browser.crash', 'Page.crash']);

export interface CdpLogEntry {
  source: string;
  level: string;
  text: string;
  url?: string;
  timestamp: number;
}

export interface LifecycleEvent {
  name: string;
  frame_id: string;
  timestamp: number;
}

export class CdpPageAdapter {
  private constructor(
    private readonly session: CDPSession,
    readonly page: Page,
  ) {}

  static async attach(
    context: BrowserContext,
    page: Page,
    handlers: {
      onLog: (e: CdpLogEntry) => void;
      onLifecycle: (e: LifecycleEvent) => void;
      /** Decide whether a redirect hop may be followed. Without it, redirects are not intercepted. */
      redirectGuard?: (url: string, resourceType: string) => Promise<{ allowed: boolean; reason: string }>;
      onRedirectBlocked?: (url: string, reason: string) => void;
      /** The code that sent a request: call frames with 0-based positions made 1-based. */
      onInitiator?: (url: string, method: string, stack: Array<{ url: string; line: number; column: number; fn: string }>) => void;
      onServerEvent?: (url: string, data: string) => void;
    },
  ): Promise<CdpPageAdapter> {
    const session = await context.newCDPSession(page);
    const a = new CdpPageAdapter(session, page);
    session.on('Log.entryAdded', (ev: { entry: { source: string; level: string; text: string; url?: string; timestamp: number } }) =>
      handlers.onLog({ source: ev.entry.source, level: ev.entry.level, text: ev.entry.text, url: ev.entry.url, timestamp: ev.entry.timestamp }),
    );
    session.on('Page.lifecycleEvent', (ev: { name: string; frameId: string; timestamp: number }) =>
      handlers.onLifecycle({ name: ev.name, frame_id: ev.frameId, timestamp: ev.timestamp }),
    );
    await a.send('Log.enable');
    await a.send('Page.enable');
    await a.send('Page.setLifecycleEventsEnabled', { enabled: true });
    await a.send('Performance.enable');
    if (handlers.onInitiator || handlers.onServerEvent) {
      type Stack = { callFrames: Array<{ url: string; lineNumber: number; columnNumber: number; functionName: string }>; parent?: Stack };
      const streams = new Map<string, string>();
      session.on('Network.requestWillBeSent', (ev: { requestId: string; request: { url: string; method: string }; type?: string; initiator: { stack?: Stack } }) => {
        if (ev.type === 'EventSource') streams.set(ev.requestId, ev.request.url);
        const frames: Array<{ url: string; line: number; column: number; fn: string }> = [];
        for (let s = ev.initiator.stack; s && frames.length < 30; s = s.parent) for (const f of s.callFrames) if (f.url) frames.push({ url: f.url, line: f.lineNumber + 1, column: f.columnNumber + 1, fn: f.functionName });
        if (frames.length && (ev.type === 'Fetch' || ev.type === 'XHR')) handlers.onInitiator?.(ev.request.url, ev.request.method, frames);
      });
      session.on('Network.eventSourceMessageReceived', (ev: { requestId: string; data: string }) => handlers.onServerEvent?.(streams.get(ev.requestId) ?? '', ev.data));
      await a.send('Network.enable');
    }
    if (handlers.redirectGuard) {
      const guard = handlers.redirectGuard;
      session.on('Fetch.requestPaused', (ev: { requestId: string; request: { url: string }; resourceType: string; redirectedRequestId?: string }) => {
        void (async () => {
          if (ev.redirectedRequestId) {
            const d = await guard(ev.request.url, ev.resourceType).catch((e: Error) => ({ allowed: false, reason: `policy check failed: ${e.message}` }));
            if (!d.allowed) {
              handlers.onRedirectBlocked?.(ev.request.url, d.reason);
              await a.send('Fetch.failRequest', { requestId: ev.requestId, errorReason: 'BlockedByClient' }).catch(() => undefined);
              return;
            }
          }
          await a.send('Fetch.continueRequest', { requestId: ev.requestId }).catch(() => undefined);
        })();
      });
      await a.send('Fetch.enable', { patterns: [{ urlPattern: '*', requestStage: 'Request' }] });
    }
    return a;
  }

  async send<T = unknown>(method: string, params?: Record<string, unknown>): Promise<T> {
    const isTestHook = TEST_HOOKS.has(method) && process.env.ABR_ENABLE_TEST_HOOKS === '1';
    if (!CDP_ALLOWLIST.has(method) && !isTestHook) {
      throw new AbrError('CDP_METHOD_NOT_ALLOWED', `CDP method ${method} is not on the reviewed allow-list`);
    }
    // Playwright's CDPSession.send is typed per method; our allow-list check is the gate.
    return (await (this.session.send as (m: string, p?: unknown) => Promise<unknown>)(method, params)) as T;
  }

  async metrics(): Promise<Record<string, number>> {
    const r = await this.send<{ metrics: Array<{ name: string; value: number }> }>('Performance.getMetrics');
    return Object.fromEntries(r.metrics.map((m) => [m.name, m.value]));
  }

  async setCpuThrottling(rate: number): Promise<void> {
    await this.send('Emulation.setCPUThrottlingRate', { rate });
  }

  async setNetworkConditions(c: { offline: boolean; latency_ms: number; download_kbps: number; upload_kbps: number }): Promise<void> {
    await this.send('Network.enable');
    await this.send('Network.emulateNetworkConditions', {
      offline: c.offline,
      latency: c.latency_ms,
      downloadThroughput: c.download_kbps <= 0 ? -1 : (c.download_kbps * 1024) / 8,
      uploadThroughput: c.upload_kbps <= 0 ? -1 : (c.upload_kbps * 1024) / 8,
    });
  }

  async setMobile(opts: { width: number; height: number; deviceScaleFactor: number; mobile: boolean; userAgent?: string }): Promise<void> {
    await this.send('Emulation.setDeviceMetricsOverride', {
      width: opts.width,
      height: opts.height,
      deviceScaleFactor: opts.deviceScaleFactor,
      mobile: opts.mobile,
    });
    await this.send('Emulation.setTouchEmulationEnabled', { enabled: opts.mobile, maxTouchPoints: opts.mobile ? 5 : 1 });
    if (opts.userAgent) await this.send('Emulation.setUserAgentOverride', { userAgent: opts.userAgent });
  }

  async clearDeviceMetrics(): Promise<void> {
    await this.send('Emulation.clearDeviceMetricsOverride');
    await this.send('Emulation.setTouchEmulationEnabled', { enabled: false });
  }

  async setTimezone(timezoneId: string): Promise<void> {
    await this.send('Emulation.setTimezoneOverride', { timezoneId });
  }

  async detach(): Promise<void> {
    await this.session.detach().catch(() => undefined);
  }
}
