import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, chmodSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Redactor } from '../../src/policy/redact.js';
import { ArtifactStore } from '../../src/evidence/artifacts.js';
import { Timeline } from '../../src/evidence/timeline.js';
import { sha256 } from '../../src/util/ids.js';

test('redaction: headers, tokens, URLs, JSON, form bodies, literals', () => {
  const r = new Redactor({ literals: ['correct-horse-battery'] });
  const h = r.headers({ Authorization: 'Bearer abc.def', Cookie: 'sid=1', 'Content-Type': 'application/json', 'X-Session-Id': 'xyz' });
  assert.match(h.Authorization, /^\[REDACTED \d+ chars\]$/);
  assert.match(h.Cookie, /REDACTED/);
  assert.match(h['X-Session-Id'], /REDACTED/);
  assert.equal(h['Content-Type'], 'application/json');

  assert.equal(r.text('header was Bearer sk-test-SUPERSECRET123456'), 'header was Bearer [REDACTED]');
  assert.equal(r.text('key sk_live_abcdefgh1234 end'), 'key [REDACTED_KEY] end');
  assert.equal(r.text('jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcdefghijklmnop'), 'jwt [REDACTED_JWT]');
  assert.equal(r.text('pw is correct-horse-battery!'), 'pw is [REDACTED_SECRET]!');
  // Repeated calls: global regexes must not keep state between inputs.
  assert.equal(r.text('Bearer aaaaaaaa'), 'Bearer [REDACTED]');
  assert.equal(r.text('Bearer bbbbbbbb'), 'Bearer [REDACTED]');

  assert.match(r.url('https://x.test/cb?code=1&access_token=abc&page=2'), /access_token=REDACTED.*page=2/);
  assert.match(r.url('https://user:hunter2@x.test/'), /REDACTED@/);

  const j = r.json({ user: { email: 'a@b.c', password: 'p', accessToken: 'zzz', shipping_address: '1 Main St', author: 'Ann', pin: 1234 }, items: [{ api_key: 'k' }] }) as Record<string, any>;
  assert.equal(j.user.password, '[REDACTED]');
  assert.equal(j.user.accessToken, '[REDACTED]');
  assert.equal(j.user.pin, '[REDACTED]');
  assert.equal(j.items[0].api_key, '[REDACTED]');
  assert.equal(j.user.shipping_address, '1 Main St', 'no false positive on "shipping"');
  assert.equal(j.user.author, 'Ann', 'no false positive on "author"');
  assert.equal(j.user.email, 'a@b.c', 'emails kept unless redact_emails');

  assert.equal(r.body('email=a%40b.c&password=hunter2', 'application/x-www-form-urlencoded'), 'email=a%40b.c&password=REDACTED');
  assert.equal(new Redactor({ emails: true }).text('mail a@b.co now'), 'mail [REDACTED_EMAIL] now');
  assert.ok(Redactor.isSensitiveKey('refresh_token') && Redactor.isSensitiveKey('sessionId') && !Redactor.isSensitiveKey('theme'));
});

test('artifacts are immutable, hashed, integrity-checked and quota-limited', () => {
  const dir = mkdtempSync(join(tmpdir(), 'abr-art-'));
  const store = new ArtifactStore(dir, 'sess_x', 1000);
  const m = store.put(Buffer.from('hello'), { kind: 'log', mime: 'text/plain' } as never);
  assert.equal(m.sha256, sha256(Buffer.from('hello')));
  assert.equal(store.read(m.artifact_id).data.toString(), 'hello');
  const file = join(dir, `${m.artifact_id}.bin`);
  assert.equal(statSync(file).mode & 0o222, 0, 'artifact files are read-only');
  chmodSync(file, 0o600);
  writeFileSync(file, 'tampered');
  assert.throws(() => store.read(m.artifact_id), /integrity/);
  assert.throws(() => store.put(Buffer.alloc(2000), { kind: 'log', mime: 'text/plain' } as never), /quota|limit|exceed/i);
  assert.throws(() => store.read('../../etc/passwd'), /No artifact/);
});

test('artifacts are encrypted at rest when ABR_ARTIFACT_KEY is set', () => {
  const prev = process.env.ABR_ARTIFACT_KEY;
  process.env.ABR_ARTIFACT_KEY = 'unit-test-key';
  try {
    const dir = mkdtempSync(join(tmpdir(), 'abr-enc-'));
    const store = new ArtifactStore(dir, 'sess_y', 1e6);
    const m = store.put(Buffer.from('top secret screenshot bytes'), { kind: 'log', mime: 'text/plain' } as never);
    assert.equal(m.encrypted, true);
    const raw = readFileSync(join(dir, `${m.artifact_id}.bin`));
    assert.ok(!raw.includes(Buffer.from('top secret')), 'plaintext not on disk');
    assert.equal(store.read(m.artifact_id).data.toString(), 'top secret screenshot bytes');
  } finally {
    if (prev === undefined) delete process.env.ABR_ARTIFACT_KEY;
    else process.env.ABR_ARTIFACT_KEY = prev;
  }
});

test('timeline: monotonic sequence, append-only JSONL', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'abr-tl-'));
  const file = join(dir, 'events.jsonl');
  const tl = new Timeline('sess_z', file);
  const a = tl.append('one', { x: 1 });
  const b = tl.append('two', { y: 2 });
  assert.equal(b.seq, a.seq + 1);
  assert.deepEqual(tl.since(a.seq).map((e) => e.type), ['two']);
  await tl.close();
  const lines = readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.deepEqual(lines.map((l) => l.type), ['one', 'two']);
});
