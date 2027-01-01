import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { AgentBrowser, BUSY_PAGE } from '../../src/agent/tools.js';
import { DEFAULT_SERVER_CONFIG, SessionManager } from '../../src/session/manager.js';

/**
 * A page whose main thread is busy (measured 2027-01-01: a WebGL watch scene
 * drawn without a GPU in a cloud sandbox) times out every click and screenshot.
 * The timeout alone says nothing the model can act on; the probe says why.
 * The busy page here blocks its thread after a click, the way a scene that
 * starts rendering does.
 */
const dir = mkdtempSync(join(tmpdir(), 'abr-busy-'));
writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'busy', private: true, scripts: { dev: 'node server.mjs' } }));
writeFileSync(join(dir, 'server.mjs'), `
import { createServer } from 'node:http';
const page = \`<!doctype html><title>Busy</title><h1>Scene</h1>
<button id="go">Start scene</button><button id="calm">Say hi</button><p id="out"></p>

<script>
document.getElementById('calm').onclick = () => { document.getElementById('out').textContent = 'hi'; };
document.getElementById('go').onclick = () => {
  // A render loop whose every frame costs 3 s, like a heavy scene on software WebGL.
  const c = document.createElement('canvas'); c.width = 300; c.height = 150; document.body.append(c);
  const g = c.getContext('2d');
  const frame = () => { g.fillStyle = '#' + Math.floor(Math.random() * 0xffffff).toString(16).padStart(6, '0'); g.fillRect(0, 0, 300, 150); const end = Date.now() + 3000; while (Date.now() < end) {} requestAnimationFrame(frame); };
  requestAnimationFrame(frame);
};
</script>\`;
const server = createServer((req, res) => { res.writeHead(200, { 'content-type': 'text/html' }); res.end(page); });
server.listen(Number(process.env.PORT) || 0, process.env.HOST || '127.0.0.1', () => console.log('listening on http://127.0.0.1:' + server.address().port));
`);

describe('busy page', () => {
  const m = new SessionManager({ ...DEFAULT_SERVER_CONFIG, data_dir: mkdtempSync(join(tmpdir(), 'abr-busy-data-')), max_level: 'external_side_effects', allow_loopback: true });
  const b = new AgentBrowser(m, { dir, actionTimeoutMs: 1500 });
  after(async () => {
    await b.close();
    await m.closeAll();
    rmSync(dir, { recursive: true, force: true });
  });

  it('a page that answers is not called busy', async () => {
    assert.match((await b.call('open', {})).text, /button "Start scene"/);
    const calm = await b.call('act', { steps: [{ do: 'click', on: 'Say hi' }] });
    assert.ok(!calm.text.includes(BUSY_PAGE), calm.text);
    // The probe itself, so a probe that always says "busy" cannot pass: it is only consulted after a timeout.
    assert.equal(await (b as unknown as { busy(): Promise<boolean> }).busy(), false);
  });

  it('with no setting, a step gets 15 s, not the runtime\'s 5 s', async () => {
    const plain = new AgentBrowser(m, { dir });
    try {
      await plain.call('open', {});
      const cfg = (plain as unknown as { session: { policy: { config: { action_timeout_ms: number } } } }).session.policy.config;
      assert.equal(cfg.action_timeout_ms, 15_000);
    } finally {
      await plain.close();
    }
  });

  it('on a page whose thread is busy, a timed-out step says why and what to do', async () => {
    await b.call('act', { steps: [{ do: 'click', on: 'Start scene' }] });
    // A screenshot needs a frame, and a busy thread draws none (what the sandbox build hit).
    const r = await b.call('look', { screenshot: true });
    assert.match(r.text, /Timeout \d+ms exceeded|timed out/i, r.text);
    assert.ok(r.text.includes(BUSY_PAGE), r.text);
  });
});
