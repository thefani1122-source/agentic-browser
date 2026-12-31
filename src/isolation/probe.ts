import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { playwright } from '../provider/load.js';
import { CHROMIUM_HARDENING_ARGS } from '../provider/playwright.js';
import type { ServerConfig } from '../session/manager.js';
import { loadArtifactKey } from '../evidence/keys.js';

/**
 * OS isolation checks (docs/deployment.md, "Isolation"). Each check is PASS, FAIL or UNAVAILABLE
 * with the evidence it was decided on. Nothing here is assumed: the Chromium sandbox is verified by
 * launching Chromium and reading the seccomp and no_new_privs state of a live renderer process from
 * /proc. "abr doctor --isolation" prints the report; "--profile production" refuses to start the
 * server unless every required check passes.
 */
export type CheckStatus = 'PASS' | 'FAIL' | 'UNAVAILABLE';

export interface IsolationCheck {
  id: string;
  status: CheckStatus;
  required_for_production: boolean;
  evidence: string;
  remedy?: string;
}

export interface TransportFacts {
  host: string;
  tls: boolean;
  behind_tls_proxy: boolean;
}

function status(pid: number | 'self'): Record<string, string> {
  try {
    const out: Record<string, string> = {};
    for (const line of readFileSync(`/proc/${pid}/status`, 'utf8').split('\n')) {
      const i = line.indexOf(':');
      if (i > 0) out[line.slice(0, i)] = line.slice(i + 1).trim();
    }
    return out;
  } catch {
    return {};
  }
}

function readInt(path: string): number | undefined {
  try {
    const v = readFileSync(path, 'utf8').trim();
    if (v === 'max') return Infinity;
    const n = Number(v.split(/\s+/)[0]);
    return Number.isFinite(n) ? n : undefined;
  } catch {
    return undefined;
  }
}

/** cgroup v2 memory.max / cpu.max, or v1 memory.limit_in_bytes / cpu.cfs_quota_us. */
export function cgroupLimits(): { memory_bytes?: number; cpu_quota?: string; version: 'v1' | 'v2' | 'none' } {
  if (existsSync('/sys/fs/cgroup/cgroup.controllers')) {
    let rel = '/';
    try {
      rel = readFileSync('/proc/self/cgroup', 'utf8').split('\n').find((l) => l.startsWith('0::'))?.slice(3) ?? '/';
    } catch {
      /* default */
    }
    const base = `/sys/fs/cgroup${rel === '/' ? '' : rel}`;
    const mem = readInt(`${base}/memory.max`);
    let cpu: string | undefined;
    try {
      cpu = readFileSync(`${base}/cpu.max`, 'utf8').trim();
    } catch {
      /* none */
    }
    return { memory_bytes: mem, cpu_quota: cpu, version: 'v2' };
  }
  if (existsSync('/sys/fs/cgroup/memory/memory.limit_in_bytes')) {
    const mem = readInt('/sys/fs/cgroup/memory/memory.limit_in_bytes');
    const q = readInt('/sys/fs/cgroup/cpu/cpu.cfs_quota_us');
    return { memory_bytes: mem !== undefined && mem > 2 ** 60 ? Infinity : mem, cpu_quota: q === undefined ? undefined : q < 0 ? 'max' : `${q}`, version: 'v1' };
  }
  return { version: 'none' };
}

/** Descendants of a pid (via /proc/<pid>/stat ppid). */
function descendants(root: number): number[] {
  const parent = new Map<number, number>();
  for (const d of readdirSync('/proc')) {
    if (!/^\d+$/.test(d)) continue;
    try {
      const stat = readFileSync(`/proc/${d}/stat`, 'utf8');
      const after = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
      parent.set(Number(d), Number(after[1]));
    } catch {
      /* gone */
    }
  }
  const out: number[] = [];
  const stack = [root];
  while (stack.length) {
    const p = stack.pop()!;
    for (const [c, pp] of parent) if (pp === p) {
      out.push(c);
      stack.push(c);
    }
  }
  return out;
}

/**
 * Launch Chromium with its sandbox on and read a renderer's /proc status. Seccomp 2 (filter mode)
 * and NoNewPrivs 1 in the renderer mean the seccomp-bpf sandbox is active.
 */
export async function verifyChromiumSandbox(): Promise<IsolationCheck> {
  const base = { id: 'chromium_sandbox_verified', required_for_production: true };
  let browser;
  try {
    browser = await (await playwright()).chromium.launch({ headless: true, chromiumSandbox: true, args: CHROMIUM_HARDENING_ARGS });
  } catch (e) {
    return { ...base, status: 'FAIL', evidence: `Chromium did not start with its sandbox: ${(e as Error).message.split('\n')[0]}`, remedy: 'Run the server as an unprivileged user (not root) on a kernel with user namespaces or the setuid sandbox helper.' };
  }
  try {
    const page = await browser.newPage();
    await page.setContent('<p>sandbox probe</p>');
    const renderers = descendants(process.pid).filter((pid) => {
      try {
        return readFileSync(`/proc/${pid}/cmdline`, 'utf8').includes('--type=renderer');
      } catch {
        return false;
      }
    });
    if (!renderers.length) return { ...base, status: 'UNAVAILABLE', evidence: 'no renderer process found under this server to inspect' };
    const st = renderers.map((pid) => ({ pid, seccomp: status(pid).Seccomp, nnp: status(pid).NoNewPrivs }));
    const ok = st.every((s) => s.seccomp === '2' && s.nnp === '1');
    return {
      ...base,
      status: ok ? 'PASS' : 'FAIL',
      evidence: `renderers ${st.map((s) => `pid ${s.pid}: Seccomp=${s.seccomp} NoNewPrivs=${s.nnp}`).join('; ')}`,
      remedy: ok ? undefined : 'The renderer is not under seccomp-bpf: check that the sandbox is not disabled (--no-sandbox) and the kernel supports seccomp.',
    };
  } finally {
    await browser.close().catch(() => undefined);
  }
}

export function staticChecks(cfg: ServerConfig, transport?: TransportFacts): IsolationCheck[] {
  const uid = process.getuid?.() ?? -1;
  const self = status('self');
  const cg = cgroupLimits();
  const checks: IsolationCheck[] = [];
  checks.push({
    id: 'unprivileged_server',
    status: uid === 0 ? 'FAIL' : 'PASS',
    required_for_production: true,
    evidence: `server uid ${uid}`,
    remedy: uid === 0 ? 'Run as a dedicated unprivileged user (see deploy/abr.service, deploy/Dockerfile). Chromium cannot keep its sandbox as root.' : undefined,
  });
  checks.push({
    id: 'chromium_sandbox_configured',
    status: cfg.chromium_sandbox ? 'PASS' : 'FAIL',
    required_for_production: true,
    evidence: cfg.chromium_sandbox ? '--chromium-sandbox is on' : 'Chromium launches with --no-sandbox (Playwright default)',
    remedy: cfg.chromium_sandbox ? undefined : 'Start with --chromium-sandbox.',
  });
  checks.push({
    id: 'no_new_privs',
    status: self.NoNewPrivs === '1' ? 'PASS' : 'FAIL',
    required_for_production: false,
    evidence: `server NoNewPrivs=${self.NoNewPrivs ?? '?'} Seccomp=${self.Seccomp ?? '?'}`,
    remedy: self.NoNewPrivs === '1' ? undefined : 'systemd NoNewPrivileges=yes or docker --security-opt no-new-privileges.',
  });
  const memLimited = cg.memory_bytes !== undefined && cg.memory_bytes !== Infinity;
  checks.push({
    id: 'memory_limit',
    status: cg.version === 'none' ? 'UNAVAILABLE' : memLimited ? 'PASS' : 'FAIL',
    required_for_production: false,
    evidence: `cgroup ${cg.version}: memory ${memLimited ? `${Math.round(cg.memory_bytes! / 1048576)} MiB` : 'unlimited'}`,
    remedy: memLimited ? undefined : 'systemd MemoryMax= or docker --memory.',
  });
  const cpuLimited = !!cg.cpu_quota && !cg.cpu_quota.startsWith('max');
  checks.push({
    id: 'cpu_limit',
    status: cg.version === 'none' ? 'UNAVAILABLE' : cpuLimited ? 'PASS' : 'FAIL',
    required_for_production: false,
    evidence: `cgroup ${cg.version}: cpu ${cg.cpu_quota ?? 'unknown'}`,
    remedy: cpuLimited ? undefined : 'systemd CPUQuota= or docker --cpus.',
  });
  checks.push({
    id: 'test_hooks_disabled',
    status: process.env.ABR_ENABLE_TEST_HOOKS === '1' ? 'FAIL' : 'PASS',
    required_for_production: true,
    evidence: `ABR_ENABLE_TEST_HOOKS=${process.env.ABR_ENABLE_TEST_HOOKS ?? 'unset'}`,
  });
  let key;
  let keyErr = '';
  try {
    key = loadArtifactKey({ dataDir: cfg.data_dir });
  } catch (e) {
    keyErr = (e as Error).message;
  }
  checks.push({
    id: 'artifact_encryption',
    status: key?.source === 'file' ? 'PASS' : 'FAIL',
    required_for_production: true,
    evidence: key ? key.description : keyErr || 'no artifact key: artifacts are stored unencrypted',
    remedy: key?.source === 'file' ? undefined : 'Set ABR_ARTIFACT_KEY_FILE to a 600-mode file outside the data directory (openssl rand -hex 32 > /etc/abr/artifact.key).',
  });
  checks.push({
    id: 'write_guard',
    status: cfg.write_guard === 'off' ? 'FAIL' : 'PASS',
    required_for_production: true,
    evidence: `write_guard=${cfg.write_guard}`,
  });
  const sameUid = Object.entries(cfg.commands).filter(([, c]) => c.run_as === undefined).map(([n]) => n);
  const withRunAs = Object.entries(cfg.commands).filter(([, c]) => c.run_as !== undefined).map(([n]) => n);
  // run_as switches uid at spawn, which needs root or CAP_SETUID+CAP_SETGID. An unprivileged server
  // without them cannot honour it: the command would fail at run time, so say so now.
  const capEff = BigInt('0x' + (self.CapEff ?? '0'));
  const canSwitch = uid === 0 || ((capEff >> 6n) & 1n) === 1n && ((capEff >> 7n) & 1n) === 1n;
  const cmdStatus = sameUid.length || (withRunAs.length && !canSwitch) ? 'FAIL' : 'PASS';
  checks.push({
    id: 'commands_separate_uid',
    status: cmdStatus,
    required_for_production: true,
    evidence: !Object.keys(cfg.commands).length
      ? 'no commands configured'
      : sameUid.length
        ? `commands running as the server uid: ${sameUid.join(', ')}`
        : canSwitch
          ? 'every command has run_as and the server can switch uid'
          : `every command has run_as, but uid ${uid} has no CAP_SETUID/CAP_SETGID, so run_as cannot be honoured`,
    remedy:
      cmdStatus === 'PASS'
        ? undefined
        : 'A command running as the server uid can read the server environment (/proc) and data directory. With an unprivileged server, run_as cannot switch users: run commands from a separate runner deployment (not provided) or configure no commands in production.',
  });
  if (transport) {
    const loop = ['127.0.0.1', '::1', 'localhost'].includes(transport.host);
    checks.push({
      id: 'transport',
      status: loop || transport.tls || transport.behind_tls_proxy ? 'PASS' : 'FAIL',
      required_for_production: true,
      evidence: `host ${transport.host}, ${transport.tls ? 'TLS' : transport.behind_tls_proxy ? 'behind TLS proxy' : 'plain HTTP'}`,
    });
  }
  checks.push({
    id: 'os_egress_filter',
    status: 'UNAVAILABLE',
    required_for_production: false,
    evidence: 'not detectable from inside the process; the per-session egress proxy is the enforced layer',
    remedy: 'Optionally add OS egress rules (deploy/abr.service IPAddressDeny=, or iptables owner match) as defence in depth.',
  });
  return checks;
}

export function productionFailures(checks: IsolationCheck[]): IsolationCheck[] {
  return checks.filter((c) => c.required_for_production && c.status !== 'PASS');
}
