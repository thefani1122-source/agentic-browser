import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CdpPageAdapter, CDP_ALLOWLIST } from '../../src/cdp/adapter.js';

// A fake CDP session records what would reach the browser; the gate must stop everything else first.
function adapter() {
  const sent: string[] = [];
  const a = Object.create(CdpPageAdapter.prototype) as CdpPageAdapter;
  Object.assign(a, { session: { send: async (m: string) => (sent.push(m), {}) } });
  return { a, sent };
}

test('CDP adapter only forwards allow-listed methods', async () => {
  const { a, sent } = adapter();
  for (const m of ['Runtime.evaluate', 'Network.getCookies', 'Storage.getCookies', 'Target.createTarget', 'Browser.close', 'Page.navigate', 'Fetch.fulfillRequest', 'Input.dispatchKeyEvent']) {
    await assert.rejects(a.send(m), /not on the reviewed allow-list/, m);
  }
  assert.deepEqual(sent, [], 'nothing reached the browser');
  await a.send('Performance.getMetrics');
  assert.deepEqual(sent, ['Performance.getMetrics']);
  assert.ok(![...CDP_ALLOWLIST].some((m) => /^(Runtime|Input|Target|Storage|Network\.getCookies|Page\.navigate)/.test(m)), 'no code-execution, input, cookie or target methods on the list');
});

test('crash hooks need ABR_ENABLE_TEST_HOOKS=1', async () => {
  const { a, sent } = adapter();
  delete process.env.ABR_ENABLE_TEST_HOOKS;
  await assert.rejects(a.send('Browser.crash'), /allow-list/);
  process.env.ABR_ENABLE_TEST_HOOKS = '1';
  try {
    await a.send('Page.crash');
    assert.deepEqual(sent, ['Page.crash']);
  } finally {
    delete process.env.ABR_ENABLE_TEST_HOOKS;
  }
});
