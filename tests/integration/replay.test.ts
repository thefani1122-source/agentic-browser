import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { networkInterfaces, tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { AgentBrowser } from '../../src/agent/tools.js';
import { DEFAULT_SERVER_CONFIG, SessionManager } from '../../src/session/manager.js';

/**
 * Replay: the journey since open, repeated after the code changes. The app
 * reads a file on every request, so "an edit" is writing that file, with no
 * restart — the same as a dev server that reloads.
 */
const dir = mkdtempSync(join(tmpdir(), 'abr-replay-'));
writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'counter', private: true, scripts: { dev: 'node server.mjs' } }));
writeFileSync(join(dir, 'server.mjs'), `
import { createServer } from 'node:http';
import { existsSync } from 'node:fs';
let count = 0;
const page = \`<!doctype html><title>Counter</title>
<h1>Counter</h1><p>Count: <output id="n">0</output></p>
<button id="add">Add one</button>
<button id="off" disabled>Locked</button>
<canvas width="50" height="50"></canvas>
<script>
document.getElementById('add').onclick = async () => {
  const r = await fetch('/api/add', { method: 'POST' });
  const j = await r.json();
  if (r.ok) document.getElementById('n').textContent = j.count;
  else document.getElementById('n').textContent = 'error';
};
</script>\`;
const server = createServer((req, res) => {
  if (req.url === '/api/add' && req.method === 'POST') {
    if (existsSync('broken')) { res.writeHead(500, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: 'count is not defined' })); return; }
    count++; res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ count })); return;
  }
  res.writeHead(200, { 'content-type': 'text/html' }); res.end(page);
});
server.listen(Number(process.env.PORT) || 0, process.env.HOST || '127.0.0.1', () => console.log('listening on http://127.0.0.1:' + server.address().port));
`);

describe('replay', () => {
  const m = new SessionManager({ ...DEFAULT_SERVER_CONFIG, data_dir: mkdtempSync(join(tmpdir(), 'abr-replay-data-')), max_level: 'external_side_effects', allow_loopback: true });
  const b = new AgentBrowser(m, { dir });
  let opened = '';
  before(async () => {
    opened = (await b.call('open', {})).text;
  });
  after(async () => {
    await b.close();
    await m.closeAll();
    rmSync(dir, { recursive: true, force: true });
  });

  it('nothing to repeat before any step', async () => {
    assert.match(opened, /button "Add one"/);
    assert.deepEqual(b.journey()?.steps, []);
    assert.equal(await b.replay(), undefined);
  });

  it('records a step given by ref as its role and name, and a key on a nameless control as a page key', async () => {
    const ref = /button "Add one" \[(e\d+)\]/.exec(opened)?.[1];
    assert.ok(ref, opened);
    const r = await b.call('act', { steps: [{ do: 'click', on: ref! }] });
    assert.doesNotMatch(r.text, /NOT DONE|PROBLEM/, r.text);
    const canvas = /canvas[^\n]*\[(e\d+)\]/.exec((await b.call('look', {})).text)?.[1];
    assert.ok(canvas, "the canvas has a ref");
    await b.call('act', { steps: [{ do: 'press', on: canvas, value: 'ArrowRight' }] });
    const j = b.journey()!;
    assert.deepEqual(j.steps[0], { do: 'click', on: 'button "Add one"' });
    assert.deepEqual(j.steps[1], { do: 'press', value: 'ArrowRight' });
    assert.equal(j.skipped, 0);
  });

  it('a click refused by the page (a disabled button) is not recorded', async () => {
    // The other not-done path — an action that ran, failed and still has events —
    // could not be produced here; its guard (`failed ? undefined : …`) stays untested.
    const before = b.journey()!.steps.length;
    const r = await b.call('act', { steps: [{ do: 'click', on: 'Locked' }] });
    assert.match(r.text, /NOT DONE\. .*disabled/);
    assert.equal(b.journey()!.steps.length, before);
  });

  it('a step that did not run is not recorded', async () => {
    const before = b.journey()!.steps.length;
    const r = await b.call('act', { steps: [{ do: 'click', on: 'No such button anywhere' }] });
    assert.match(r.text, /NOT DONE/);
    assert.equal(b.journey()!.steps.length, before);
  });

  it('after an edit that breaks it, replay names the step and the backend\'s answer', async () => {
    writeFileSync(join(dir, 'broken'), '1');
    const r = (await b.replay())!;
    assert.equal(r.ok, false, r.text);
    assert.equal(r.failedAt, 1);
    assert.match(r.text, /✗ Step 1 of \d+ failed/);
    assert.match(r.text, /POST \/api\/add → 500/);
    assert.match(r.text, /count is not defined/);
  });

  it('after the fix, the same journey passes, and repeating did not add to it', async () => {
    rmSync(join(dir, 'broken'));
    const steps = b.journey()!.steps.length;
    const r = (await b.replay())!;
    assert.equal(r.ok, true, r.text);
    assert.match(r.text, /^✓ All \d+ steps? from http:\/\/127\.0\.0\.1:\d+\/ ran again with no problem: click button "Add one"/);
    assert.equal(b.journey()!.steps.length, steps);
  });

  it('a point in a screenshot is counted as not recorded, never guessed', async () => {
    await b.call('look', { screenshot: true });
    await b.call('act', { steps: [{ do: 'click', on: '5,5' }] });
    assert.equal(b.journey()!.skipped, 1);
    assert.match((await b.replay())!.text, /1 step could not be recorded and was left out/);
  });

  it('a journey on a page not served from this machine is never repeated', async (t) => {
    const ip = Object.values(networkInterfaces()).flat().find((x) => x && !x.internal && x.family === 'IPv4')?.address;
    if (!ip) return t.skip('no address other than loopback');
    const url = `http://${ip}:4478/`;
    const server = spawn(process.execPath, ['server.mjs'], { cwd: dir, env: { ...process.env, HOST: ip, PORT: '4478' }, stdio: ['ignore', 'pipe', 'inherit'] });
    const m2 = new SessionManager({ ...DEFAULT_SERVER_CONFIG, data_dir: mkdtempSync(join(tmpdir(), 'abr-replay-site-')), max_level: 'external_side_effects', default_allowed_origins: [url.slice(0, -1)], private_origins: [url.slice(0, -1)] });
    const site = new AgentBrowser(m2, {});
    try {
      await once(server.stdout!, 'data');
      await site.call('open', { url });
      let asked = 0;
      site.ask = async () => (asked++, true);
      const clicked = await site.call('act', { steps: [{ do: 'click', on: 'Add one' }] });
      assert.match(clicked.text, /POST \/api\/add → 200/, clicked.text);
      assert.equal(site.journey()!.steps.length, 1);
      const r = (await site.replay())!;
      assert.equal(r.ok, true);
      assert.equal(r.steps, 0);
      assert.equal(asked, 1, 'replay asked nobody, because it sent nothing');
      assert.match(r.text, /^Not repeated: the journey started on http:\/\/[\d.]+:4478\/, which is not served from this machine/);
      assert.equal(((await site.call('inspect', { what: 'network' })).text.match(/POST \/api\/add → 200/g) ?? []).length, 1, 'the click was not sent a second time');
    } finally {
      server.kill();
      await site.close();
      await m2.closeAll();
    }
  });

  it('open starts a new journey; close forgets it', async () => {
    await b.call('open', {});
    assert.deepEqual(b.journey()?.steps, []);
    await b.call('close', {});
    assert.equal(b.journey(), undefined);
  });
});
