import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BrowserService } from '../../src/service/service.js';
import { DEFAULT_SERVER_CONFIG, type ServerConfig } from '../../src/session/manager.js';
import { startTestApp, TEST_USER, type TestApp } from '../../testapp/server.js';

export { TEST_USER };

/** A real test app + a real BrowserService (real Chromium per session). No mocks. */
export interface Harness {
  app: TestApp;
  svc: BrowserService;
  dataDir: string;
  call: (tool: string, input?: Record<string, unknown>) => Promise<any>;
  callRaw: (tool: string, input?: Record<string, unknown>) => Promise<{ data: any; images?: Array<{ artifact_id: string; mime: string; base64: string }> }>;
  session: (extra?: Record<string, unknown>) => Promise<string>;
  login: (sid: string) => Promise<void>;
  close: () => Promise<void>;
}

export async function harness(cfg: Partial<ServerConfig> = {}): Promise<Harness> {
  const app = await startTestApp();
  const dataDir = mkdtempSync(join(tmpdir(), 'abr-it-'));
  const svc = new BrowserService({ ...DEFAULT_SERVER_CONFIG, data_dir: dataDir, max_level: 'external_side_effects', test_origins: [app.url], private_origins: [app.url, app.otherUrl], ...cfg });
  const callRaw = async (tool: string, input: Record<string, unknown> = {}) => (await svc.call(tool, input)) as { data: any; images?: any[] };
  const call = async (tool: string, input: Record<string, unknown> = {}) => (await callRaw(tool, input)).data;
  const session = async (extra: Record<string, unknown> = {}) => {
    const d = await call('browser_session_create', { allowed_origins: [app.url], ...extra });
    assert.equal(d.status, 'success', JSON.stringify(d.error ?? d));
    return d.session_id as string;
  };
  const login = async (sid: string) => {
    await call('browser_navigate', { session_id: sid, url: `${app.url}/login` });
    await call('browser_act', { session_id: sid, action: 'fill', target: { label: 'Email' }, value: TEST_USER.email });
    await call('browser_act', { session_id: sid, action: 'fill', target: { label: 'Password' }, value: TEST_USER.password });
    const r = await call('browser_act', { session_id: sid, action: 'click', target: { role: 'button', name: 'Sign in' }, expect: [{ type: 'text', text: 'Signed in as' }] });
    assert.equal(r.status, 'success', JSON.stringify(r.error ?? r.postcondition));
  };
  return {
    app,
    svc,
    dataDir,
    call,
    callRaw,
    session,
    login,
    close: async () => {
      await svc.shutdown();
      await app.close();
    },
  };
}

/** Assert a tool result status, printing the structured error on mismatch. */
export function expectStatus(d: any, status: string, msg = ''): void {
  assert.equal(d.status, status, `${msg} expected ${status}, got ${d.status}: ${JSON.stringify(d.error ?? d).slice(0, 800)}`);
}
