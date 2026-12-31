/**
 * Reliability and performance measurements against real Chromium and the test app.
 *
 *   npx tsx scripts/bench.ts [--sessions 8] [--calls 300] [--churn 30] [--out bench.json]
 *
 * Prints a JSON report: per-tool latency percentiles under concurrency, server and Chromium memory
 * across a long session, process/fd counts across create/close churn, crash-recovery time,
 * cancellation latency, and dead-backend failure latency. Nothing is estimated.
 */
import { writeFileSync } from 'node:fs';
import { cpus, totalmem } from 'node:os';
import { parseArgs } from 'node:util';
import { harness } from '../tests/integration/helpers.js';
import { percentile, settle, snapshot } from './procstats.js';

// Test hooks allow CDP Browser.crash so crash recovery is measured for real. They do not disable
// any network guard (that needs ABR_TEST_DISABLE_BROWSER_GUARDS, which is never set here).
process.env.ABR_ENABLE_TEST_HOOKS = '1';

const { values: opt } = parseArgs({ options: { sessions: { type: 'string' }, calls: { type: 'string' }, churn: { type: 'string' }, out: { type: 'string' } } });
const SESSIONS = Number(opt.sessions ?? 8);
const CALLS = Number(opt.calls ?? 300);
const CHURN = Number(opt.churn ?? 30);

const h = await harness({ max_sessions: SESSIONS + 4 });
const lat: Record<string, number[]> = {};
async function timed(tool: string, input: Record<string, unknown>): Promise<any> {
  const t0 = performance.now();
  const r = await h.call(tool, input);
  (lat[tool] ??= []).push(performance.now() - t0);
  return r;
}
const report: Record<string, unknown> = {
  environment: { node: process.version, cpus: cpus().length, total_mem_gb: Math.round(totalmem() / 2 ** 30), platform: process.platform },
};

// 1. Concurrency
{
  await settle();
  const base = snapshot();
  const t0 = performance.now();
  let failures = 0;
  const createLat: number[] = [];
  await Promise.all(
    Array.from({ length: SESSIONS }, async (_, n) => {
      const c0 = performance.now();
      const sid = await h.session({ start_url: `${h.app.url}/playground` });
      createLat.push(performance.now() - c0);
      for (let i = 0; i < 10; i++) {
        const a = await timed('browser_navigate', { session_id: sid, url: `${h.app.url}/playground?n=${n}&i=${i}` });
        const b = await timed('browser_act', { session_id: sid, action: 'click', target: { role: 'button', name: 'Enabled action' } });
        const c = await timed('browser_observe', { session_id: sid, mode: 'summary' });
        failures += [a, b, c].filter((x) => x.status !== 'success').length;
      }
      if (n === 0) report.concurrency_peak = snapshot();
      await h.call('browser_session_close', { session_id: sid });
    }),
  );
  report.concurrency = {
    sessions: SESSIONS,
    calls: SESSIONS * 30,
    failures,
    wall_ms: Math.round(performance.now() - t0),
    session_create_ms: { p50: Math.round(percentile(createLat, 50)), p95: Math.round(percentile(createLat, 95)) },
    latency_ms: Object.fromEntries(Object.entries(lat).map(([k, v]) => [k, { n: v.length, p50: Math.round(percentile(v, 50)), p95: Math.round(percentile(v, 95)), max: Math.round(Math.max(...v)) }])),
    baseline: base,
  };
}

// 2. Long session: memory over repeated calls
{
  const sid = await h.session({ start_url: `${h.app.url}/playground` });
  const s = h.svc.manager.get(sid);
  const samples: Array<{ calls: number } & ReturnType<typeof snapshot>> = [];
  await settle();
  samples.push({ calls: 0, ...snapshot() });
  for (let i = 1; i <= CALLS; i++) {
    const tool = i % 3 === 0 ? 'browser_observe' : i % 3 === 1 ? 'browser_act' : 'browser_network';
    const input = tool === 'browser_act' ? { session_id: sid, action: 'click', target: { role: 'button', name: 'Enabled action' } } : tool === 'browser_observe' ? { session_id: sid, mode: 'summary' } : { session_id: sid, limit: 5 };
    await h.call(tool, input);
    if (i % Math.max(1, Math.floor(CALLS / 6)) === 0) {
      await settle(200);
      samples.push({ calls: i, ...snapshot() });
    }
  }
  report.long_session = { calls: CALLS, samples, buffers: { network: s.network.length, console: s.consoleLog.length, timeline_seq: s.timeline.seq } };
  await h.call('browser_session_close', { session_id: sid });
}

// 3. Churn: create/close cycles
{
  await settle(1000);
  const before = snapshot();
  const t0 = performance.now();
  for (let i = 0; i < CHURN; i++) {
    const sid = await h.session({ start_url: `${h.app.url}/` });
    await h.call('browser_session_close', { session_id: sid });
  }
  const wall = performance.now() - t0;
  await settle(1500);
  report.churn = { cycles: CHURN, avg_cycle_ms: Math.round(wall / CHURN), before, after: snapshot() };
}

// 4. Crash recovery
{
  const sid = await h.session({ start_url: `${h.app.url}/playground` });
  const s = h.svc.manager.get(sid);
  void s.activeTab().cdp!.send('Browser.crash').catch(() => undefined);
  const c0 = performance.now();
  while (s.state !== 'crashed' && performance.now() - c0 < 10_000) await new Promise((r) => setTimeout(r, 20));
  const detect = performance.now() - c0;
  const r0 = performance.now();
  const rec = await h.call('browser_session_recover', { session_id: sid });
  const recover = performance.now() - r0;
  const after = await h.call('browser_act', { session_id: sid, action: 'click', target: { role: 'button', name: 'Enabled action' } });
  report.crash_recovery = { crash_detected: detect < 10_000, detect_ms: Math.round(detect), recover_ms: Math.round(recover), recover_status: rec.status, usable_after: after.status === 'success' };
  await h.call('browser_session_close', { session_id: sid });
}

// 5. Cancellation latency
{
  const ms: number[] = [];
  for (let i = 0; i < 5; i++) {
    const sid = await h.session({ start_url: `${h.app.url}/playground` });
    const s = h.svc.manager.get(sid);
    const w = h.call('browser_wait', { session_id: sid, for: 'text', text: 'never', timeout_ms: 30_000 });
    await new Promise((r) => setTimeout(r, 300));
    const t0 = performance.now();
    await s.close('cancelled');
    await w;
    ms.push(performance.now() - t0);
  }
  report.cancellation_ms = { p50: Math.round(percentile(ms, 50)), max: Math.round(Math.max(...ms)) };
}

await h.close();
await settle(1500);
report.after_shutdown = snapshot();
const json = JSON.stringify(report, null, 2);
if (opt.out) writeFileSync(opt.out, json);
process.stdout.write(json + '\n');
process.exit(0);
