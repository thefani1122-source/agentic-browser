/**
 * OS isolation: the production profile must refuse to start unless isolation is verified, and the
 * Chromium sandbox check must read the real renderer state (seccomp-bpf + no_new_privs) rather than
 * trusting the configuration flag.
 *
 * The positive path needs a non-root user. When the suite runs as root and the `abrtest` user exists
 * (this repository's container), the server is started as that user via setpriv. When the suite runs
 * as a non-root user (CI), it runs directly. If neither is possible the positive test is skipped and
 * reported as such: it is never counted as passed.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, chownSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { randomBytes } from 'node:crypto';
import { staticChecks, productionFailures } from '../../src/isolation/probe.js';
import type { ServerConfig } from '../../src/session/manager.js';

const ROOT = resolve(import.meta.dirname, '../..');
const CLI = join(ROOT, 'src/interfaces/cli.ts');
const NODE = process.execPath;
const isRoot = process.getuid?.() === 0;

function abrtestIds(): { uid: number; gid: number } | undefined {
  const r = spawnSync('id', ['-u', 'abrtest'], { encoding: 'utf8' });
  if (r.status !== 0) return undefined;
  const g = spawnSync('id', ['-g', 'abrtest'], { encoding: 'utf8' });
  return { uid: Number(r.stdout.trim()), gid: Number(g.stdout.trim()) };
}

/** argv prefix + env to run the CLI as an unprivileged user, or undefined when impossible. */
function unprivileged(home: string): { argv: string[]; env: NodeJS.ProcessEnv } | undefined {
  const base: NodeJS.ProcessEnv = { PATH: `${resolve(NODE, '..')}:/usr/bin:/bin`, HOME: home, TMPDIR: home };
  if (process.env.PLAYWRIGHT_BROWSERS_PATH) base.PLAYWRIGHT_BROWSERS_PATH = process.env.PLAYWRIGHT_BROWSERS_PATH;
  if (!isRoot) return { argv: [NODE], env: base };
  const ids = abrtestIds();
  if (!ids) return undefined;
  chownSync(home, ids.uid, ids.gid);
  return { argv: ['setpriv', `--reuid=${ids.uid}`, `--regid=${ids.gid}`, '--init-groups', NODE], env: base };
}

function cfg(over: Partial<ServerConfig>): ServerConfig {
  return {
    data_dir: mkdtempSync(join(tmpdir(), 'abr-iso-data-')),
    max_level: 'sandbox_actions',
    default_allowed_origins: [],
    commands: {},
    chromium_sandbox: true,
    write_guard: 'actions',
    ...over,
  } as ServerConfig;
}

test('static checks flag every unsafe production setting', () => {
  const saved = { hooks: process.env.ABR_ENABLE_TEST_HOOKS, key: process.env.ABR_ARTIFACT_KEY_FILE, pass: process.env.ABR_ARTIFACT_KEY };
  process.env.ABR_ENABLE_TEST_HOOKS = '1';
  delete process.env.ABR_ARTIFACT_KEY_FILE;
  delete process.env.ABR_ARTIFACT_KEY;
  try {
    const checks = staticChecks(cfg({ chromium_sandbox: false, write_guard: 'off', commands: { lint: { cmd: 'true', args: [] } } }), { host: '0.0.0.0', tls: false, behind_tls_proxy: false });
    const failing = new Set(productionFailures(checks).map((c) => c.id));
    for (const id of ['chromium_sandbox_configured', 'test_hooks_disabled', 'artifact_encryption', 'write_guard', 'commands_separate_uid', 'transport']) {
      assert.ok(failing.has(id), `${id} must fail: ${JSON.stringify(checks.find((c) => c.id === id))}`);
    }
    // An environment that cannot be inspected is reported as UNAVAILABLE, never PASS.
    assert.equal(checks.find((c) => c.id === 'os_egress_filter')?.status, 'UNAVAILABLE');
  } finally {
    for (const [k, v] of [['ABR_ENABLE_TEST_HOOKS', saved.hooks], ['ABR_ARTIFACT_KEY_FILE', saved.key], ['ABR_ARTIFACT_KEY', saved.pass]] as const) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});

test('serve --profile production refuses to start with failing checks, and says which', () => {
  const dir = mkdtempSync(join(tmpdir(), 'abr-iso-'));
  try {
    // No --chromium-sandbox and no artifact key: required checks fail regardless of uid.
    const r = spawnSync(NODE, ['--import', 'tsx', CLI, 'serve', '--profile', 'production', '--port', '0', '--data-dir', join(dir, 'data')], {
      cwd: ROOT,
      encoding: 'utf8',
      timeout: 120_000,
      env: { PATH: process.env.PATH, HOME: dir, PLAYWRIGHT_BROWSERS_PATH: process.env.PLAYWRIGHT_BROWSERS_PATH ?? '' },
    });
    assert.notEqual(r.status, 0, 'production profile must not start');
    assert.match(r.stderr, /required isolation check\(s\) did not pass/);
    assert.match(r.stderr, /chromium_sandbox_configured/);
    assert.match(r.stderr, /artifact_encryption/);
    if (isRoot) {
      assert.match(r.stderr, /unprivileged_server: server uid 0/);
      assert.match(r.stderr, /chromium_sandbox_verified/);
    }
    assert.doesNotMatch(r.stderr, /ABR listening/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('doctor --isolation reports production_ready=false and exits 1 when requirements fail', () => {
  const dir = mkdtempSync(join(tmpdir(), 'abr-iso-'));
  try {
    const r = spawnSync(NODE, ['--import', 'tsx', CLI, 'doctor', '--isolation', '--data-dir', join(dir, 'data')], {
      cwd: ROOT,
      encoding: 'utf8',
      timeout: 120_000,
      env: { PATH: process.env.PATH, HOME: dir, PLAYWRIGHT_BROWSERS_PATH: process.env.PLAYWRIGHT_BROWSERS_PATH ?? '' },
    });
    assert.equal(r.status, 1);
    const report = JSON.parse(r.stdout);
    assert.equal(report.production_ready, false);
    assert.ok(report.failing_required.includes('artifact_encryption'));
    assert.ok(report.isolation.find((c: { id: string }) => c.id === 'chromium_sandbox_verified'), 'the live sandbox check always runs');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('as an unprivileged user with a key file, the renderer is verified under seccomp and production serve starts', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'abr-iso-home-'));
  chmodSync(home, 0o700);
  const run = unprivileged(home);
  if (!run) {
    t.skip('NOT TESTED: running as root and no unprivileged "abrtest" user exists');
    rmSync(home, { recursive: true, force: true });
    return;
  }
  const keyDir = join(home, 'keys');
  mkdirSync(keyDir, { mode: 0o700 });
  const keyFile = join(keyDir, 'artifact.key');
  writeFileSync(keyFile, randomBytes(32).toString('hex') + '\n', { mode: 0o600 });
  if (isRoot) {
    const ids = abrtestIds()!;
    chownSync(keyDir, ids.uid, ids.gid);
    chownSync(keyFile, ids.uid, ids.gid);
  }
  const env = { ...run.env, ABR_ARTIFACT_KEY_FILE: keyFile };
  const common = ['--chromium-sandbox', '--data-dir', join(home, 'data')];
  try {
    const doc = spawnSync(run.argv[0], [...run.argv.slice(1), '--import', 'tsx', CLI, 'doctor', '--isolation', ...common], { cwd: ROOT, encoding: 'utf8', timeout: 120_000, env });
    // The unprivileged user must be able to read this checkout (e.g. not under a 0700 directory).
    // If it cannot, fail with the reason rather than a JSON parse error; never skip silently.
    assert.ok(doc.stdout.trim(), `doctor --isolation produced no report as the unprivileged user (status ${doc.status}). Is ${ROOT} readable by that user? stderr: ${doc.stderr.slice(0, 800)}`);
    const report = JSON.parse(doc.stdout);
    const sandbox = report.isolation.find((c: { id: string }) => c.id === 'chromium_sandbox_verified');
    // Skip only for a genuine sandbox refusal by the host; any other launch failure (e.g. a browser the
    // user cannot read) is a real failure of this test, not "not tested".
    const sandboxRefused = /did not start with its sandbox/.test(sandbox.evidence) && /sandbox|namespace|zygote|setuid|EPERM|Operation not permitted/i.test(sandbox.evidence.replace(/^Chromium did not start with its sandbox:/, ''));
    if (sandbox.status !== 'PASS' && sandboxRefused) {
      // A host that forbids unprivileged sandboxes (e.g. AppArmor userns restriction) is a real
      // deployment blocker; report it as not tested here rather than passing.
      t.skip(`NOT TESTED on this host: ${sandbox.evidence}`);
      return;
    }
    assert.equal(sandbox.status, 'PASS', sandbox.evidence);
    assert.match(sandbox.evidence, /Seccomp=2 NoNewPrivs=1/);
    assert.equal(report.isolation.find((c: { id: string }) => c.id === 'unprivileged_server').status, 'PASS');
    assert.equal(report.isolation.find((c: { id: string }) => c.id === 'artifact_encryption').status, 'PASS');
    assert.deepEqual(report.failing_required, []);
    assert.equal(doc.status, 0);

    // run_as cannot be honoured by an unprivileged server: the check must say so, not pass.
    const cmdFile = join(home, 'commands.json');
    writeFileSync(cmdFile, JSON.stringify({ t: { cmd: 'true', run_as: 'nobody' } }), { mode: 0o644 });
    const withCmd = spawnSync(run.argv[0], [...run.argv.slice(1), '--import', 'tsx', CLI, 'doctor', '--isolation', ...common, '--command-config', cmdFile], { cwd: ROOT, encoding: 'utf8', timeout: 120_000, env });
    const cmdCheck = JSON.parse(withCmd.stdout).isolation.find((c: { id: string }) => c.id === 'commands_separate_uid');
    assert.equal(cmdCheck.status, 'FAIL', JSON.stringify(cmdCheck));
    assert.match(cmdCheck.evidence, /cannot be honoured/);

    // The production profile now starts and listens.
    const child = spawn(run.argv[0], [...run.argv.slice(1), '--import', 'tsx', CLI, 'serve', '--profile', 'production', '--port', '0', ...common], { cwd: ROOT, env, stdio: ['ignore', 'ignore', 'pipe'] });
    let err = '';
    child.stderr.on('data', (d) => (err += d));
    const started = await new Promise<boolean>((res) => {
      const timer = setTimeout(() => res(false), 120_000);
      child.stderr.on('data', () => {
        if (/ABR listening/.test(err)) {
          clearTimeout(timer);
          res(true);
        }
      });
      child.on('exit', () => {
        clearTimeout(timer);
        res(false);
      });
    });
    child.kill('SIGTERM');
    await new Promise((r) => child.once('exit', r).once('error', r));
    assert.ok(started, `production serve did not start:\n${err}`);
    assert.match(err, /production profile: \d+\/\d+ isolation checks passed/);
    assert.doesNotMatch(err, /[0-9a-f]{32,}/, 'no token or key material in startup output');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
