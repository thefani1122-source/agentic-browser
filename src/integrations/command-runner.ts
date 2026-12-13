import { spawn, spawnSync } from 'node:child_process';
import { chownSync, existsSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { AbrError } from '../contracts/types.js';

/**
 * Process execution for operator-allow-listed commands (docs/security-model.md, "Command runner").
 *
 * The agent can only pick a command name; the operator defines the executable, arguments,
 * environment and limits. Each run:
 *  - starts from an EMPTY environment: a short allow-list (PATH, LANG, TZ, CI), a per-run HOME and
 *    TMPDIR, the variables the operator lists in inherit_env, and the operator's own env values.
 *    Nothing else of the server's environment (cloud keys, tokens, DATABASE_URL…) is inherited.
 *  - runs in its own process group, so timeouts, session cancellation and completion kill the whole
 *    tree (TERM, then KILL after a grace period), not only the direct child.
 *  - gets a private run directory (HOME, TMPDIR) that is removed afterwards.
 *  - runs under prlimit resource limits (CPU seconds, open files, file size, optionally address
 *    space and, with a separate uid, process count). If limits are configured and prlimit is
 *    missing, the run is refused rather than run unlimited.
 *  - can run as a separate unprivileged uid (run_as), which is what keeps it from reading the
 *    server's own files and /proc/<server>/environ; that needs the server to start as root.
 *  - has its output size-capped and redacted (session secrets plus the values of the server's
 *    secret-looking environment variables) before it is stored or returned.
 */
export interface CommandLimits {
  /** RLIMIT_CPU, seconds of CPU time per process (default: timeout seconds + 5). */
  cpu_s?: number;
  /** RLIMIT_NOFILE (default 1024). */
  nofile?: number;
  /** RLIMIT_FSIZE in MiB: largest file a process may write (default 512). */
  fsize_mb?: number;
  /** RLIMIT_AS in MiB. Off by default: V8 and Chromium reserve large virtual ranges. */
  as_mb?: number;
  /** RLIMIT_NPROC. Only applied with run_as (it counts per uid). */
  nproc?: number;
}

export interface CommandSpec {
  cmd: string;
  args: string[];
  /** Working directory (the operator's project). Default: the private run directory. */
  cwd?: string;
  timeout_ms?: number;
  /** Operator-defined environment values. */
  env?: Record<string, string>;
  /** Names of server environment variables the operator explicitly passes through. */
  inherit_env?: string[];
  /** Run as this unprivileged user (name or uid). Requires the server to run as root. */
  run_as?: string | number;
  limits?: CommandLimits;
  /** Output kept (stdout+stderr), bytes. Default 2 MiB. */
  max_output_bytes?: number;
}

export interface CommandRunResult {
  exit_code: number | null;
  signal: string | null;
  timed_out: boolean;
  cancelled: boolean;
  output: string;
  output_truncated: boolean;
  duration_ms: number;
  /** What the process actually got: evidence for reports. */
  execution: {
    env_names: string[];
    uid: number;
    gid: number;
    cwd: string;
    run_dir_removed: boolean;
    limits: Record<string, number>;
    limits_enforced_by: 'prlimit' | 'none';
    process_group: number | null;
    group_killed: boolean;
    kill_signals: string[];
  };
}

/** Never passed to a command, whatever the configuration says. */
const DENIED_ENV = /^(ABR_(AGENT|OPERATOR)_TOKEN|ABR_ARTIFACT_KEY.*|ABR_.*TOKEN.*|LD_PRELOAD|LD_LIBRARY_PATH|NODE_OPTIONS)$/;
/** Server variables whose values are redacted from command output. */
const SECRET_NAME = /(TOKEN|SECRET|PASSW(OR)?D|PASS$|CREDENTIAL|API_?KEY|PRIVATE_?KEY|ACCESS_?KEY|SESSION_?KEY|AUTH|COOKIE|DATABASE_URL|_DSN$|^DSN$|CONNECTION_STRING)/i;
const BASE_PATH = '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin';

export function validateCommandSpec(name: string, c: CommandSpec): void {
  if (!/^[A-Za-z0-9_.-]{1,64}$/.test(name)) throw new AbrError('INVALID_CONFIG', `command name "${name}" must be 1-64 of [A-Za-z0-9_.-]`, { recoverable: false });
  if (!c.cmd || typeof c.cmd !== 'string') throw new AbrError('INVALID_CONFIG', `command "${name}": cmd is required`, { recoverable: false });
  for (const k of [...Object.keys(c.env ?? {}), ...(c.inherit_env ?? [])]) {
    if (DENIED_ENV.test(k)) throw new AbrError('INVALID_CONFIG', `command "${name}": environment variable ${k} can never be passed to a command`, { recoverable: false });
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) throw new AbrError('INVALID_CONFIG', `command "${name}": invalid environment variable name "${k}"`, { recoverable: false });
  }
  if (c.run_as !== undefined && (c.run_as === 0 || c.run_as === 'root')) throw new AbrError('INVALID_CONFIG', `command "${name}": run_as must be an unprivileged user`, { recoverable: false });
}

let prlimitPath: string | null | undefined;
function findPrlimit(): string | null {
  if (prlimitPath !== undefined) return prlimitPath;
  prlimitPath = ['/usr/bin/prlimit', '/bin/prlimit', '/usr/local/bin/prlimit'].find((p) => existsSync(p)) ?? null;
  return prlimitPath;
}

function resolveUser(u: string | number): { uid: number; gid: number } {
  if (typeof u === 'number' || /^\d+$/.test(u)) {
    const uid = Number(u);
    const g = spawnSync('id', ['-g', String(uid)], { encoding: 'utf8' });
    return { uid, gid: g.status === 0 ? Number(g.stdout.trim()) : uid };
  }
  const a = spawnSync('id', ['-u', u], { encoding: 'utf8' });
  const b = spawnSync('id', ['-g', u], { encoding: 'utf8' });
  if (a.status !== 0 || b.status !== 0) throw new AbrError('INVALID_CONFIG', `run_as user "${u}" does not exist`, { recoverable: false });
  return { uid: Number(a.stdout.trim()), gid: Number(b.stdout.trim()) };
}

/** Values of the server's secret-looking environment variables, for output redaction. */
export function serverSecretValues(env: NodeJS.ProcessEnv = process.env): string[] {
  return Object.entries(env)
    .filter(([k, v]) => !!v && v.length >= 6 && SECRET_NAME.test(k))
    .map(([, v]) => v as string);
}

export function redactValues(text: string, values: string[]): string {
  let out = text;
  for (const v of [...new Set(values)].sort((a, b) => b.length - a.length)) if (v.length >= 6) out = out.split(v).join('[REDACTED]');
  return out;
}

function killGroup(pgid: number, sig: NodeJS.Signals): boolean {
  try {
    process.kill(-pgid, sig);
    return true;
  } catch {
    return false;
  }
}

export async function runCommand(c: CommandSpec, opts: { runDir: string; signal?: AbortSignal; redact?: (s: string) => string; graceMs?: number }): Promise<CommandRunResult> {
  const started = Date.now();
  const timeout = c.timeout_ms ?? 120_000;
  const grace = opts.graceMs ?? 2000;
  const maxOut = c.max_output_bytes ?? 2 * 1024 * 1024;
  const amRoot = typeof process.getuid === 'function' && process.getuid() === 0;

  let user: { uid: number; gid: number } | undefined;
  if (c.run_as !== undefined) {
    if (!amRoot) throw new AbrError('ISOLATION_UNAVAILABLE', `run_as "${c.run_as}" needs the server to start as root (it drops to that uid per command); refusing to run as the server's own user instead`, { recoverable: false });
    user = resolveUser(c.run_as);
    if (user.uid === 0) throw new AbrError('INVALID_CONFIG', 'run_as resolved to uid 0', { recoverable: false });
  }

  // Private run directory: HOME and TMPDIR live here and are removed afterwards.
  const home = join(opts.runDir, 'home');
  const tmp = join(opts.runDir, 'tmp');
  const work = join(opts.runDir, 'work');
  for (const d of [opts.runDir, home, tmp, work]) mkdirSync(d, { recursive: true, mode: 0o700 });
  if (user) for (const d of [opts.runDir, home, tmp, work]) chownSync(d, user.uid, user.gid);

  const env: Record<string, string> = { PATH: BASE_PATH, LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8', TZ: 'UTC', CI: '1', HOME: home, TMPDIR: tmp, NO_COLOR: '1' };
  // The server's PATH is kept only for its directories that exist (tools like node from nvm).
  if (process.env.PATH) env.PATH = [...new Set([...process.env.PATH.split(':').filter((p) => p.startsWith('/') && existsSync(p)), ...BASE_PATH.split(':')])].join(':');
  for (const k of c.inherit_env ?? []) if (!DENIED_ENV.test(k) && process.env[k] !== undefined) env[k] = process.env[k] as string;
  for (const [k, v] of Object.entries(c.env ?? {})) if (!DENIED_ENV.test(k)) env[k] = v;

  const limits: Record<string, number> = {
    cpu: c.limits?.cpu_s ?? Math.ceil(timeout / 1000) + 5,
    nofile: c.limits?.nofile ?? 1024,
    fsize: (c.limits?.fsize_mb ?? 512) * 1024 * 1024,
  };
  if (c.limits?.as_mb) limits.as = c.limits.as_mb * 1024 * 1024;
  if (user && c.limits?.nproc) limits.nproc = c.limits.nproc;
  const prlimit = findPrlimit();
  if (!prlimit) throw new AbrError('ISOLATION_UNAVAILABLE', 'prlimit (util-linux) is not installed: refusing to run a command without resource limits', { recoverable: false });
  const argv = [...Object.entries(limits).map(([k, v]) => `--${k}=${v}`), '--', c.cmd, ...c.args];

  const cwd = c.cwd ?? work;
  const kill_signals: string[] = [];
  let group_killed = false;
  let timedOut = false;
  let cancelled = false;

  const child = spawn(prlimit, argv, {
    cwd,
    env,
    shell: false,
    detached: true, // new session and process group: the whole tree can be signalled
    stdio: ['ignore', 'pipe', 'pipe'],
    ...(user ? { uid: user.uid, gid: user.gid } : {}),
  });
  const pgid = child.pid ?? null;

  let buf = '';
  let truncated = false;
  const add = (d: Buffer) => {
    if (buf.length + d.length <= maxOut) buf += d.toString();
    else {
      if (buf.length < maxOut) buf += d.toString().slice(0, maxOut - buf.length);
      truncated = true;
    }
  };
  child.stdout?.on('data', add);
  child.stderr?.on('data', add);

  const terminate = (why: 'timeout' | 'cancel') => {
    if (why === 'timeout') timedOut = true;
    else cancelled = true;
    if (!pgid) return;
    if (killGroup(pgid, 'SIGTERM')) kill_signals.push('SIGTERM');
    setTimeout(() => {
      if (killGroup(pgid, 'SIGKILL')) kill_signals.push('SIGKILL');
    }, grace).unref();
  };
  const timer = setTimeout(() => terminate('timeout'), timeout);
  const onAbort = () => terminate('cancel');
  if (opts.signal?.aborted) onAbort();
  else opts.signal?.addEventListener('abort', onAbort, { once: true });

  const { code, signal } = await new Promise<{ code: number | null; signal: string | null }>((res) => {
    let exited: { code: number | null; signal: string | null } | undefined;
    child.on('error', (e) => {
      buf += `spawn error: ${e.message}\n`;
      res({ code: -1, signal: null });
    });
    child.on('exit', (code, sig) => {
      exited = { code, signal: sig };
      // The leader is gone; anything it left behind in its group (background jobs) is killed now,
      // which also closes inherited stdout/stderr so 'close' can fire.
      if (pgid && killGroup(pgid, 'SIGKILL')) {
        group_killed = true;
        kill_signals.push('SIGKILL(group cleanup)');
      }
      setTimeout(() => res(exited!), 1500).unref();
    });
    child.on('close', () => res(exited ?? { code: child.exitCode, signal: child.signalCode }));
  });
  clearTimeout(timer);
  opts.signal?.removeEventListener('abort', onAbort);
  if (pgid && killGroup(pgid, 'SIGKILL')) group_killed = true; // nothing must outlive the run

  let removed = false;
  try {
    rmSync(opts.runDir, { recursive: true, force: true });
    removed = true;
  } catch {
    /* reported */
  }
  const output = opts.redact ? opts.redact(buf) : buf;
  return {
    exit_code: code,
    signal,
    timed_out: timedOut,
    cancelled,
    output,
    output_truncated: truncated,
    duration_ms: Date.now() - started,
    execution: {
      env_names: Object.keys(env).sort(),
      uid: user?.uid ?? (process.getuid?.() ?? -1),
      gid: user?.gid ?? (process.getgid?.() ?? -1),
      cwd,
      run_dir_removed: removed,
      limits,
      limits_enforced_by: 'prlimit',
      process_group: pgid,
      group_killed: group_killed || kill_signals.length > 0,
      kill_signals,
    },
  };
}
