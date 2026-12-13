/**
 * Process measurements from /proc (Linux): the server's own RSS/heap/fds and every descendant
 * process (Chromium browser, renderers, GPU/utility, egress helpers). Used by scripts/bench.ts and
 * the reliability tests so numbers are measured, not assumed.
 */
import { readdirSync, readFileSync } from 'node:fs';

function children(pid: number): number[] {
  const out: number[] = [];
  let tasks: string[] = [];
  try {
    tasks = readdirSync(`/proc/${pid}/task`);
  } catch {
    return out;
  }
  for (const t of tasks) {
    try {
      for (const c of readFileSync(`/proc/${pid}/task/${t}/children`, 'utf8').trim().split(/\s+/)) if (c) out.push(Number(c));
    } catch {
      /* gone */
    }
  }
  return out;
}

export function descendants(pid = process.pid): number[] {
  const out: number[] = [];
  const stack = children(pid);
  while (stack.length) {
    const p = stack.pop()!;
    out.push(p);
    stack.push(...children(p));
  }
  return out;
}

function rssKb(pid: number | 'self'): number {
  try {
    const m = readFileSync(`/proc/${pid}/status`, 'utf8').match(/^VmRSS:\s+(\d+)/m);
    return m ? Number(m[1]) : 0;
  } catch {
    return 0;
  }
}

function isChromium(pid: number): boolean {
  try {
    return /chrom|headless_shell/i.test(readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0')[0] ?? '');
  } catch {
    return false;
  }
}

export interface ProcSnapshot {
  server_rss_mb: number;
  server_heap_mb: number;
  server_fds: number;
  descendant_processes: number;
  chromium_processes: number;
  descendants_rss_mb: number;
}

export function snapshot(): ProcSnapshot {
  const d = descendants();
  let fds = 0;
  try {
    fds = readdirSync('/proc/self/fd').length;
  } catch {
    /* not linux */
  }
  return {
    server_rss_mb: Math.round(rssKb('self') / 102.4) / 10,
    server_heap_mb: Math.round(process.memoryUsage().heapUsed / 104857.6) / 10,
    server_fds: fds,
    descendant_processes: d.length,
    chromium_processes: d.filter(isChromium).length,
    descendants_rss_mb: Math.round(d.reduce((a, p) => a + rssKb(p), 0) / 102.4) / 10,
  };
}

export function percentile(values: number[], p: number): number {
  if (!values.length) return NaN;
  const s = [...values].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))]!;
}

export async function settle(ms = 500): Promise<void> {
  (globalThis as { gc?: () => void }).gc?.();
  await new Promise((r) => setTimeout(r, ms));
}
