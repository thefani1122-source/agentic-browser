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
<button id="never" style="display:none">Hidden</button>
<script>
document.getElementById('calm').onclick = () => { document.getElementById('out').textContent = 'hi'; };
document.getElementById('go').onclick = () => {
  const frame = () => { const end = Date.now() + 4000; while (Date.now() < end) {} setTimeout(frame, 0); };
  setTimeout(frame, 0);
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

  it('a timeout on a calm page is not blamed on a busy thread', async () => {
    assert.match((await b.call('open', {})).text, /button "Start scene"/);
    const r = await b.call('act', { steps: [{ do: 'click', on: 'css=#never' }] });
    assert.ok(!r.text.includes(BUSY_PAGE), r.text);
  });

  it('on a page whose thread is busy, a timed-out step says why and what to do', async () => {
    await b.call('act', { steps: [{ do: 'click', on: 'Start scene' }] });
    const r = await b.call('act', { steps: [{ do: 'click', on: 'Say hi' }] });
    assert.match(r.text, /Timeout \d+ms exceeded|timed out/i, r.text);
    assert.ok(r.text.includes(BUSY_PAGE), r.text);
  });
});
