import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { ArtifactStore } from '../../src/evidence/artifacts.js';
import { loadArtifactKey } from '../../src/evidence/keys.js';
import { BrowserService } from '../../src/service/service.js';
import { DEFAULT_SERVER_CONFIG } from '../../src/session/manager.js';

/**
 * Artifact security (docs/security-model.md, "Artifacts"): key placement, encryption at rest,
 * authentication before every read, per-session keys, retention, and screenshot masking verified
 * on the pixels of real Chromium screenshots.
 */

const keyDir = mkdtempSync(join(tmpdir(), 'abr-key-'));
const keyFile = join(keyDir, 'artifact.key');
writeFileSync(keyFile, randomBytes(32).toString('hex'), { mode: 0o600 });
const SECRET_TEXT = 'PLAINTEXT-MARKER-4f1c9a evidence body';

let page: Server;
let pageUrl = '';
let svc: BrowserService;
let dataDir: string;

before(async () => {
  page = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end(`<!doctype html><title>pay</title><style>input{display:block;width:300px;height:40px;margin:8px;background:#fff;border:0;font-size:24px}body{background:#fff;margin:0}</style>
      <input id="card" name="cardnumber" autocomplete="cc-number" value="4111111111111111">
      <input id="cvc" name="cvc" value="123">
      <input id="otp" autocomplete="one-time-code" value="987654">
      <input id="plain" name="city" value="Springfield">
      <div id="marked" data-abr-mask style="width:300px;height:40px;margin:8px">account 12345</div>`);
  });
  await new Promise<void>((r) => page.listen(0, '127.0.0.1', () => r()));
  pageUrl = `http://127.0.0.1:${(page.address() as AddressInfo).port}`;
  process.env.ABR_ARTIFACT_KEY_FILE = keyFile;
  dataDir = mkdtempSync(join(tmpdir(), 'abr-sec-art-'));
  svc = new BrowserService({ ...DEFAULT_SERVER_CONFIG, data_dir: dataDir, max_level: 'interact', private_origins: [pageUrl] });
});

after(async () => {
  delete process.env.ABR_ARTIFACT_KEY_FILE;
  await svc.shutdown();
  page.close();
});

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const call = async (tool: string, input: Record<string, unknown> = {}): Promise<any> => (await svc.call(tool, input)).data;

test('key file: refused inside the data directory, inside the working tree, with open permissions or bad content', () => {
  const data = mkdtempSync(join(tmpdir(), 'abr-kd-'));
  const inData = join(data, 'k');
  writeFileSync(inData, randomBytes(32).toString('hex'), { mode: 0o600 });
  assert.throws(() => loadArtifactKey({ dataDir: data, env: { ABR_ARTIFACT_KEY_FILE: inData } }), /inside the data directory/);
  const tree = mkdtempSync(join(tmpdir(), 'abr-tree-'));
  mkdirSync(join(tree, '.git'));
  const inTree = join(tree, 'k');
  writeFileSync(inTree, randomBytes(32).toString('hex'), { mode: 0o600 });
  assert.throws(() => loadArtifactKey({ dataDir: data, workTree: tree, env: { ABR_ARTIFACT_KEY_FILE: inTree } }), /inside the working tree/);
  const open = join(keyDir, 'open.key');
  writeFileSync(open, randomBytes(32).toString('hex'), { mode: 0o644 });
  chmodSync(open, 0o644);
  assert.throws(() => loadArtifactKey({ dataDir: data, env: { ABR_ARTIFACT_KEY_FILE: open } }), /too open/);
  const weak = join(keyDir, 'weak.key');
  writeFileSync(weak, 'password123', { mode: 0o600 });
  assert.throws(() => loadArtifactKey({ dataDir: data, env: { ABR_ARTIFACT_KEY_FILE: weak } }), /32 random bytes/);
  const k = loadArtifactKey({ dataDir: data, env: { ABR_ARTIFACT_KEY_FILE: keyFile } });
  assert.equal(k?.source, 'file');
  assert.ok(!JSON.stringify(k?.description).includes(readFileSync(keyFile, 'utf8')), 'the description never contains the key');
});

test('encrypted at rest; every read authenticates; tampering and swapping are detected', () => {
  const key = loadArtifactKey({ dataDir: '/nonexistent', env: { ABR_ARTIFACT_KEY_FILE: keyFile } })!;
  const dir = mkdtempSync(join(tmpdir(), 'abr-store-'));
  const a = new ArtifactStore(join(dir, 'a'), 'sess_a', 1e7, key);
  const m1 = a.put(Buffer.from(SECRET_TEXT), { kind: 'note', mime: 'text/plain' });
  const m2 = a.put(Buffer.from(SECRET_TEXT + ' two'), { kind: 'note', mime: 'text/plain' });
  assert.equal(m1.encrypted, true);
  const f1 = join(dir, 'a', `${m1.artifact_id}.bin`);
  const f2 = join(dir, 'a', `${m2.artifact_id}.bin`);
  assert.ok(!readFileSync(f1).includes(Buffer.from('PLAINTEXT-MARKER')), 'ciphertext on disk');
  assert.equal(a.read(m1.artifact_id).data.toString(), SECRET_TEXT);

  const orig1 = readFileSync(f1);
  const flipped = Buffer.from(orig1);
  flipped[flipped.length - 1] ^= 0x01;
  chmodSync(f1, 0o600);
  writeFileSync(f1, flipped);
  assert.throws(() => a.read(m1.artifact_id), /ARTIFACT_INTEGRITY|failed authentication/);
  writeFileSync(f1, readFileSync(f2)); // swap: valid ciphertext of another artifact
  assert.throws(() => a.read(m1.artifact_id), /failed authentication/, 'artifact id is bound by AAD');
  writeFileSync(f1, orig1);
  assert.equal(a.read(m1.artifact_id).data.toString(), SECRET_TEXT, 'restored file reads again');

  // Same master key, another session: its derived key and AAD differ.
  const b = new ArtifactStore(join(dir, 'b'), 'sess_b', 1e7, key);
  const mb = b.put(Buffer.from('other session'), { kind: 'note', mime: 'text/plain' });
  chmodSync(join(dir, 'b', `${mb.artifact_id}.bin`), 0o600);
  writeFileSync(join(dir, 'b', `${mb.artifact_id}.bin`), orig1);
  assert.throws(() => b.read(mb.artifact_id), /failed authentication/, 'cannot be moved between sessions');

  // Explicitly without a key: stored in clear (reported), still integrity-checked by hash.
  const c = new ArtifactStore(join(dir, 'c'), 'sess_c', 1e7, null);
  const mc = c.put(Buffer.from(SECRET_TEXT), { kind: 'note', mime: 'text/plain' });
  assert.equal(mc.encrypted, false);
  assert.equal(c.encrypted, false);
  const fc = join(dir, 'c', `${mc.artifact_id}.bin`);
  chmodSync(fc, 0o600);
  writeFileSync(fc, Buffer.from(SECRET_TEXT.replace('evidence', 'EVIDENCE')));
  assert.throws(() => c.read(mc.artifact_id), /integrity check/);
});

/** Read pixels of a PNG by decoding it in the browser itself (no image library needed). */
async function pixel(sid: string, png: string, x: number, y: number): Promise<number[]> {
  const s = svc.manager.get(sid);
  return s.activeTab().page.evaluate(
    async ({ png, x, y }) => {
      const img = new Image();
      img.src = `data:image/png;base64,${png}`;
      await img.decode();
      const c = document.createElement('canvas');
      c.width = img.width;
      c.height = img.height;
      const g = c.getContext('2d')!;
      g.drawImage(img, 0, 0);
      return [...g.getImageData(x, y, 1, 1).data];
    },
    { png, x, y },
  );
}

test('screenshots mask card numbers, CVC, one-time codes and marked elements; ordinary fields stay visible', async () => {
  const d = await call('browser_session_create', { allowed_origins: [pageUrl], start_url: pageUrl });
  assert.equal(d.status, 'success', JSON.stringify(d.error));
  const sid = d.session_id;
  const s = svc.manager.get(sid);
  const shot = await call('browser_screenshot', { session_id: sid, inline: false });
  assert.equal(shot.status, 'success', JSON.stringify(shot.error));
  const art = s.artifacts.read(shot.artifact.artifact_id);
  assert.ok(art.meta.encrypted, 'stored encrypted');
  assert.deepEqual(art.meta.redaction, ['sensitive_fields_masked']);
  const png = art.data.toString('base64');
  const dpr = await s.activeTab().page.evaluate(() => devicePixelRatio);
  const boxes = await s.activeTab().page.evaluate(() =>
    ['card', 'cvc', 'otp', 'plain', 'marked'].map((id) => {
      const r = document.getElementById(id)!.getBoundingClientRect();
      return { id, x: r.left + 4, y: r.top + r.height / 2 };
    }),
  );
  const isMask = (p: number[]) => p[0] > 200 && p[1] < 60 && p[2] > 200; // Playwright's magenta mask
  for (const b of boxes) {
    const p = await pixel(sid, png, Math.round(b.x * dpr), Math.round(b.y * dpr));
    if (b.id === 'plain') assert.ok(!isMask(p), `ordinary field should be visible: ${p}`);
    else assert.ok(isMask(p), `${b.id} not masked: ${p}`);
  }
  // Text extraction still redacts by pattern; the card number never appears in clear.
  const ext = await call('browser_extract', { session_id: sid });
  assert.ok(!JSON.stringify(ext).includes('4111111111111111'), 'card number not echoed by extract');
  await call('browser_session_close', { session_id: sid });
});

test('retention deletes ended sessions, including ones the server still remembers', async () => {
  const d = await call('browser_session_create', { allowed_origins: [pageUrl], start_url: pageUrl });
  const sid = d.session_id;
  await call('browser_screenshot', { session_id: sid, inline: false });
  await call('browser_session_close', { session_id: sid });
  const dir = join(dataDir, 'sessions', sid);
  assert.ok(existsSync(dir));
  assert.equal(svc.manager.sweepRetention(), 0, 'inside the retention window nothing is removed');
  svc.manager.get(sid).closedAt = Date.now() - (DEFAULT_SERVER_CONFIG.retention_hours + 1) * 3600_000;
  assert.ok(svc.manager.sweepRetention() >= 1);
  assert.ok(!existsSync(dir), 'session directory deleted');
  assert.throws(() => svc.manager.get(sid), /Unknown session|SESSION_NOT_FOUND/, 'evicted from memory');
  assert.ok(!readdirSync(join(dataDir, 'sessions')).includes(sid));
});
