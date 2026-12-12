import type { Browser, BrowserContext, BrowserContextOptions } from 'playwright';
import type { BrowserCapabilities } from '../contracts/types.js';

/**
 * Provider-neutral boundary (spec §4.3 D). The rest of the runtime talks to a BrowserHandle and a
 * Playwright BrowserContext (Playwright is itself cross-engine), never to CDP directly; CDP lives
 * behind the diagnostics adapter and is optional per capability.
 */
export type EngineName = 'chromium' | 'firefox' | 'webkit';

export interface LaunchOptions {
  /** Keep Chromium's OS sandbox on (needs a non-root user and user namespaces). */
  chromiumSandbox?: boolean;
  engine: EngineName;
  headless: boolean;
  /** Extra args are never taken from the agent; only server configuration may set them. */
  args?: string[];
  downloadsPath?: string;
}

export interface ConnectOptions {
  engine: EngineName;
  /** CDP websocket/http endpoint of an existing browser. Only allowed when the server enables it. */
  endpoint: string;
}

export interface BrowserHandle {
  id: string;
  engine: EngineName;
  browser: Browser;
  version: string;
  launched: boolean; // false when connected to an existing browser
  headless: boolean;
}

export interface ContextHandle {
  browser: BrowserHandle;
  context: BrowserContext;
}

export interface BrowserProvider {
  readonly name: string;
  launch(options: LaunchOptions): Promise<BrowserHandle>;
  connect(options: ConnectOptions): Promise<BrowserHandle>;
  createContext(browser: BrowserHandle, options: BrowserContextOptions): Promise<ContextHandle>;
  listCapabilities(browser: BrowserHandle): Promise<BrowserCapabilities>;
  closeContext(context: ContextHandle): Promise<void>;
  closeBrowser(browser: BrowserHandle): Promise<void>;
}
