import { test } from 'node:test';
import assert from 'node:assert/strict';
import { log } from '../../src/util/log.js';

// Regression: a field named "level" (e.g. a permission level) used to overwrite the log level.
test('log fields cannot overwrite ts, level or msg', () => {
  const lines: string[] = [];
  const orig = process.stderr.write.bind(process.stderr);
  (process.stderr as unknown as { write: (s: string) => boolean }).write = (s: string) => (lines.push(s), true);
  try {
    log('warn', 'real message', { level: 'debug', msg: 'forged', ts: 'forged', permission_level: 'interact' });
  } finally {
    (process.stderr as unknown as { write: typeof orig }).write = orig;
  }
  assert.equal(lines.length, 1);
  const rec = JSON.parse(lines[0]) as Record<string, string>;
  assert.equal(rec.level, 'warn');
  assert.equal(rec.msg, 'real message');
  assert.notEqual(rec.ts, 'forged');
  assert.equal(rec.permission_level, 'interact');
});
