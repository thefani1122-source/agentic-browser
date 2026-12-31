import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { AppRunner } from '../../src/app/runner.js';

/** A server that prints whether it can see HOST_SECRET, then listens and prints its address. */
const SERVER = `const s = require('node:http').createServer((q, r) => r.end('<p>ok</p>'));
console.log('secret=' + (process.env.HOST_SECRET ?? 'absent') + ' mine=' + (process.env.MINE ?? 'absent'));
s.listen(0, '127.0.0.1', () => console.log('ready http://127.0.0.1:' + s.address().port));`;

async function seen(env?: NodeJS.ProcessEnv): Promise<string> {
  const dir = mkdtempSync(join(tmpdir(), 'abr-env-'));
  writeFileSync(join(dir, 'server.cjs'), SERVER);
  process.env.HOST_SECRET = 'sk-host';
  const app = new AppRunner({ dir, start: [`"${process.execPath}" server.cjs`], env });
  try {
    await app.start(20_000);
    return app.lines.map((l) => l.text).find((t) => t.startsWith('secret=')) ?? '';
  } finally {
    delete process.env.HOST_SECRET;
    await app.stop();
  }
}

describe('app environment', () => {
  it('without env the app runs with this process environment', async () => {
    assert.equal(await seen(), 'secret=sk-host mine=absent');
  });
  it('with env the app gets exactly that environment, not the host credential', async () => {
    const { HOST_SECRET: _drop, ...rest } = process.env;
    assert.equal(await seen({ ...rest, MINE: 'yes' }), 'secret=absent mine=yes');
  });
});
