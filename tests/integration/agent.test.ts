import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync } from 'node:fs';
import { networkInterfaces, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { AgentBrowser } from '../../src/agent/tools.js';
import { DEFAULT_SERVER_CONFIG, SessionManager, type ServerConfig } from '../../src/session/manager.js';

/** The six agent tools against a real browser and a real app with one bug per button. */
const dir = resolve('tests/fixtures/shop');
const managers: SessionManager[] = [];
function browser(cfg: Partial<ServerConfig> = {}): AgentBrowser {
  const m = new SessionManager({ ...DEFAULT_SERVER_CONFIG, data_dir: mkdtempSync(join(tmpdir(), 'abr-agent-')), max_level: 'external_side_effects', allow_loopback: true, ...cfg });
  managers.push(m);
  return new AgentBrowser(m, { dir });
}
const click = (b: AgentBrowser, on: string) => b.call('act', { steps: [{ do: 'click', on }] });

describe('agent tools', () => {
  const b = browser();
  let first = '';
  before(async () => {
    first = (await b.call('open', {})).text;
  });
  after(async () => {
    await b.close();
    for (const m of managers) await m.closeAll();
  });

  it('open starts the app and shows the page with refs', () => {
    assert.match(first, /^opened http:\/\/127\.0\.0\.1:\d+\/$/m);
    assert.match(first, /button "Add order" \[e\d+\]/);
    assert.match(first, /spinbutton "Quantity" = "2"/);
    assert.doesNotMatch(first, /PROBLEM/);
    assert.ok(first.length < 1500, `${first.length} characters`);
  });

  it('refused request: what was sent, what the backend said, and both source lines', async () => {
    const r = await b.call('act', { steps: [{ do: 'fill', on: 'Product', value: 'Pen' }, { do: 'click', on: 'Add order' }, { do: 'click', on: 'Export' }] });
    assert.match(r.text, /PROBLEM POST \/api\/orders → 422\. Backend says: .*quantity: Required/);
    assert.match(r.text, /sent \{"product":"Pen","qty":2\}/);
    assert.match(r.text, /public\/shop\.js:9 /);
    assert.match(r.text, /handled at server\.mjs:9 /);
    assert.match(r.text, /\+ status: Something went wrong/);
    assert.match(r.text, /1 step not done/, 'a problem stops the steps after it');
  });

  it('data under another name than the page reads', async () => {
    const r = await click(b, 'Load products');
    assert.match(r.text, /PROBLEM GET \/api\/products returned 2 records in "items" \(first: Blue Kettle\), but none of them is on the page/);
    assert.match(r.text, /never reads "items"; the code reads "products"/);
  });

  it('error inside a 200, dead button, double request, crash', async () => {
    assert.match((await click(b, 'Save settings')).text, /PROBLEM POST \/api\/settings → 200, but the answer inside is an error: permission denied/);
    const dead = await click(b, 'Export');
    assert.match(dead.text, /PROBLEM Nothing happened: .* The button has no click handler/);
    assert.match((await click(b, 'Copy link')).text, /CHECK The button's handler ran/);
    assert.match((await click(b, 'Create invoice')).text, /PROBLEM POST \/api\/invoices was sent 2 times/);
    const crash = await click(b, 'Show details');
    assert.match(crash.text, /PROBLEM The page's script crashed: TypeError/);
    assert.match(crash.text, /at public\/shop\.js:35 +say\(user\.profile\.name\);/);
  });

  it('backend crash: the failing server line and the silent page', async () => {
    const r = await click(b, 'Refund');
    assert.match(r.text, /POST \/api\/refunds\/7 → 500\. Backend says: internal error/);
    assert.match(r.text, /backend failed at server\.mjs:19 /);
    assert.match(r.text, /server log:\s+TypeError: Cannot read properties of undefined/);
    assert.match(r.text, /PROBLEM The page shows the user nothing about that failure/);
  });

  it('waits for a slow answer, not for an open event stream', async () => {
    const r = await click(b, 'Run report');
    assert.match(r.text, /\+ status: Report: 42/);
    assert.match(r.text, /GET \/api\/report → 200 in 1\.5 s \{total\}/);
    assert.doesNotMatch(r.text, /STILL WAITING/);
    const t = Date.now();
    await click(b, 'Export');
    assert.ok(Date.now() - t < 1500, `a dead click took ${Date.now() - t} ms`);
  });

  it('WebSocket messages, confirm(), a select built from divs', async () => {
    const chat = await click(b, 'Send message');
    assert.match(chat.text, /websocket sent hello/);
    assert.match(chat.text, /websocket received pong/);
    const del = await click(b, 'Delete order');
    assert.match(del.text, /dialog \(confirm\): "Delete this order\?" was accepted/);
    assert.match(del.text, /\+ status: Order deleted/);
    assert.match((await b.call('act', { dialog: 'dismiss', steps: [{ do: 'click', on: 'Delete order' }] })).text, /was dismissed/);
    assert.match((await b.call('act', { steps: [{ do: 'select', on: 'Country', value: 'Pakistan' }] })).text, /"Country" = "Pakistan"/);
  });

  it('does not guess between two controls, and says what is there instead', async () => {
    const two = await click(b, 'Edit');
    assert.equal(two.isError, true);
    assert.match(two.text, /2 controls match "Edit"/);
    const ref = /\[(e\d+)\]/.exec(two.text)![1];
    assert.notEqual((await click(b, ref)).isError, true);
    const none = await click(b, 'Load product list');
    assert.match(none.text, /NOT DONE\. Nothing visible is called "Load product list"[\s\S]*Load products/);
  });

  it('check, inspect, look', async () => {
    assert.match((await b.call('check', { text: 'Shop admin', request: 'POST /api/invoices 201' })).text, /^PASS/);
    const bad = await b.call('check', { no_errors: true });
    assert.match(bad.text, /^FAIL\n/);
    const n = /#(\d+) POST \/api\/orders/.exec((await b.call('inspect', { what: 'network' })).text)![1];
    assert.match((await b.call('inspect', { what: `#${n}` })).text, /"field": "quantity"/);
    assert.equal((await b.call('inspect', { what: 'page', js: '1 + 1' })).text, '2');
    assert.match((await b.call('inspect', { what: 'server' })).text, /ready on/);
    assert.match((await b.call('inspect', { what: 'Add order' })).text, /"tag": "button"/);
    assert.equal((await b.call('look', { screenshot: true })).images?.length, 1);
    assert.match((await b.call('look', { find: 'country' })).text, /combobox "Country"/);
  });

  it('a new page is shown whole, and back works', async () => {
    assert.match((await click(b, 'Second page')).text, /# Second page/);
    assert.match((await b.call('act', { steps: [{ do: 'back' }] })).text, /# Shop admin/);
  });

  it('phone size starts a clean browser', async () => {
    const r = await b.call('open', { url: '/', device: 'iPhone 13' });
    assert.match(r.text, /# Shop admin/);
    assert.equal((await b.call('inspect', { what: 'x', js: 'innerWidth' })).text, '390');
    assert.match((await b.call('open', { url: '/', device: 'Nokia 3310' })).text, /Unknown device/);
  });

  it('takes the app down with it when the client dies', async () => {
    const child = spawn(process.execPath, ['--import', 'tsx', 'src/interfaces/cli.ts', 'mcp', '--app', dir, '--start', 'node server.mjs'], { env: { ...process.env, PORT: '4478' }, stdio: ['pipe', 'pipe', 'ignore'] });
    const send = (m: object) => child.stdin!.write(`${JSON.stringify({ jsonrpc: '2.0', ...m })}\n`);
    send({ id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } } });
    send({ method: 'notifications/initialized' });
    send({ id: 2, method: 'tools/call', params: { name: 'open', arguments: {} } });
    let out = '';
    for await (const d of child.stdout!) if ((out += d).includes('Shop admin')) break; // leaving the loop closes the pipe
    const up = () => fetch('http://127.0.0.1:4478/second').then(() => true, () => false);
    assert.equal(await up(), true);
    send({ id: 3, method: 'tools/call', params: { name: 'look', arguments: {} } });
    await once(child, 'exit');
    assert.equal(await up(), false);
  });

  it('on a real website a person decides about paying, sending and deleting', async (t) => {
    const ip = Object.values(networkInterfaces()).flat().find((n) => n && !n.internal && n.family === 'IPv4')?.address;
    if (!ip) return t.skip('no address other than loopback');
    // Any address that is not this machine's loopback counts as a real website.
    const url = `http://${ip}:4477`;
    const server = spawn(process.execPath, ['server.mjs'], { cwd: dir, env: { ...process.env, HOST: ip, PORT: '4477' }, stdio: ['ignore', 'pipe', 'inherit'] });
    const site = browser({ default_allowed_origins: [url], private_origins: [url] });
    try {
      await once(server.stdout!, 'data');
      const asked: string[] = [];
      const opened = await site.call('open', { url });
      assert.match(opened.text, /# Shop admin/);
      assert.match((await click(site, 'Delete order')).text, /NOT DONE.*cannot ask the person/);
      site.ask = async (q) => (asked.push(q), asked.length > 1);
      assert.match((await click(site, 'Delete order')).text, /NOT DONE\. The person said no/);
      assert.match((await site.call('act', { dialog: 'accept', steps: [{ do: 'click', on: 'Delete order' }] })).text, /\+ status: Order deleted/);
      assert.match(asked[0], new RegExp(`real website ${ip.replaceAll('.', '\\.')}`));
      assert.equal((await site.call('inspect', { what: 'x', js: '1' })).isError, true);
    } finally {
      server.kill();
      await site.close();
    }
  });
});
