import assert from 'node:assert/strict';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { validateCommandSpec } from '../../src/integrations/command-runner.js';
import { BrowserService } from '../../src/service/service.js';
import { DEFAULT_SERVER_CONFIG, type ServerConfig } from '../../src/session/manager.js';

/**
 * Command runner hardening (docs/security-model.md, "Command runner"). Fake credentials are put in
 * the server's own environment; commands try to read them directly, through /proc, and from the
 * server's token file. Process-tree tests look for survivors with ps after the run.
 */

const FAKE = {
  AWS_SECRET_ACCESS_KEY: 'fakeAWSsecret0123456789abcdefXYZ',
  GITHUB_TOKEN: 'ghp_fakeGithubToken0123456789abcdefgh',
  DATABASE_URL: 'postgres://admin:fakeDbPassw0rd@db.internal:5432/prod',
};
for (const [k, v] of Object.entries(FAKE)) process.env[k] = v;

// /proc/<pid>/environ shows a process's environment as of exec, so the "server" whose environment
// commands try to steal is a decoy started with the fake credentials (as the real server would be).
const decoy: ChildProcess = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { env: { ...process.env, ...FAKE, ABR_OPERATOR_TOKEN: 'op-fake-token-123456' }, stdio: 'ignore' });
const DPID = decoy.pid!;
const isRoot = process.getuid?.() === 0;
const hasRunner = isRoot && spawnSync('id', ['-u', 'abrtest']).status === 0;
let dataDir: string;
let tokenFile: string;
let svc: BrowserService;
const node = process.execPath;
const marker = `abrsleep${process.pid}`;

const commands: ServerConfig['commands'] = {
  env: { cmd: node, args: ['-e', 'console.log(JSON.stringify(process.env))'] },
  // Prints the server's environment if it can read it (same uid can).
  procenv: { cmd: 'sh', args: ['-c', `tr '\\0' '\\n' < /proc/${DPID}/environ || echo READ_FAILED`] },
  // Base64 defeats literal redaction: only a separate uid stops this one.
  procenv_b64: { cmd: 'bash', args: ['-c', `set -o pipefail; tr '\\0' '\\n' < /proc/${DPID}/environ | grep '^GITHUB_TOKEN=' | base64 -w0 || echo READ_FAILED`] },
  tree: { cmd: 'bash', args: ['-c', `sleep 301 & sleep 302 & echo started; exec -a ${marker}a sleep 303`], timeout_ms: 1500 },
  slow: { cmd: 'bash', args: ['-c', `sleep 311 & echo started; exec -a ${marker}b sleep 312`], timeout_ms: 60_000 },
  leftover: { cmd: 'bash', args: ['-c', `(exec -a ${marker}c sleep 321 &) ; echo done`] },
  limits: { cmd: 'sh', args: ['-c', 'ulimit -n; head -c 3000000 /dev/zero > big.bin; echo wrote=$?'], limits: { nofile: 256, fsize_mb: 1 } },
  operator_env: { cmd: node, args: ['-e', 'console.log(process.env.API_URL, process.env.NODE_ENV_PASSED)'], env: { API_URL: 'http://localhost:3000' }, inherit_env: ['NODE_ENV_PASSED'] },
};

before(async () => {
  process.env.NODE_ENV_PASSED = 'yes-from-server';
  dataDir = mkdtempSync(join(tmpdir(), 'abr-sec-cmd-'));
  tokenFile = join(dataDir, 'tokens.json');
  writeFileSync(tokenFile, JSON.stringify({ operator: 'op-fake-token-123456' }), { mode: 0o600 });
  chmodSync(dataDir, 0o700);
  if (hasRunner) {
    commands.as_runner_env = { cmd: 'sh', args: ['-c', `id -u; tr '\\0' '\\n' < /proc/${DPID}/environ || echo READ_FAILED`], run_as: 'abrtest' };
    commands.as_runner_b64 = { cmd: 'bash', args: ['-c', `set -o pipefail; tr '\\0' '\\n' < /proc/${DPID}/environ | grep '^GITHUB_TOKEN=' | base64 -w0 || echo READ_FAILED`], run_as: 'abrtest' };
    commands.as_runner_tokens = { cmd: 'sh', args: ['-c', `cat ${tokenFile} || echo READ_FAILED`], run_as: 'abrtest' };
    commands.as_runner_tree = { cmd: 'bash', args: ['-c', `sleep 331 & exec -a ${marker}d sleep 332`], run_as: 'abrtest', timeout_ms: 1500, limits: { nproc: 64 } };
  }
  svc = new BrowserService({ ...DEFAULT_SERVER_CONFIG, data_dir: dataDir, max_level: 'test_mutation', commands });
});

after(async () => {
  await svc.shutdown();
  spawnSync('pkill', ['-f', marker]);
  decoy.kill('SIGKILL');
});

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const call = async (tool: string, input: Record<string, unknown> = {}): Promise<any> => (await svc.call(tool, input)).data;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const survivors = (pattern: string) => {
  const out = (spawnSync('pgrep', ['-af', pattern], { encoding: 'utf8' }).stdout ?? '').trim().split('\n').filter(Boolean);
  if (out.length) console.log(`survivors of ${pattern}:`, out);
  return out.length;
};

async function session(): Promise<string> {
  const d = await call('browser_session_create', { permission_level: 'test_mutation' });
  assert.equal(d.status, 'success', JSON.stringify(d.error ?? d));
  return d.session_id;
}
const run = (sid: string, command: string) => call('browser_diagnostics', { session_id: sid, op: 'run', command });

test('commands start from an empty environment: server credentials are not inherited', async () => {
  const sid = await session();
  const r = await run(sid, 'env');
  assert.equal(r.exit_code, 0, r.output_tail);
  const env = JSON.parse(r.output_tail.trim().split('\n').pop()!);
  for (const k of Object.keys(FAKE)) assert.equal(env[k], undefined, `${k} was inherited`);
  for (const v of Object.values(FAKE)) assert.ok(!r.output_tail.includes(v));
  assert.ok(!Object.keys(env).some((k) => k.startsWith('ABR_')), 'no ABR_* variable');
  assert.match(env.HOME, /abr-run-/, 'private HOME');
  assert.equal(env.TMPDIR.startsWith(env.HOME.replace(/\/home$/, '')), true, 'private TMPDIR');
  assert.ok(!existsSync(env.HOME), 'run directory removed afterwards');
  assert.deepEqual(r.execution.env_names, Object.keys(env).filter((k) => k !== '_' && k !== 'PWD' && k !== 'SHLVL').sort(), 'evidence lists the names it was given');
  await call('browser_session_close', { session_id: sid });
});

test('operator-defined and explicitly inherited variables are passed; dangerous names are refused at config time', async () => {
  const sid = await session();
  const r = await run(sid, 'operator_env');
  assert.match(r.output_tail, /http:\/\/localhost:3000 yes-from-server/);
  await call('browser_session_close', { session_id: sid });
  assert.throws(() => validateCommandSpec('x', { cmd: 'true', args: [], inherit_env: ['ABR_OPERATOR_TOKEN'] }), /can never be passed/);
  assert.throws(() => validateCommandSpec('x', { cmd: 'true', args: [], env: { LD_PRELOAD: '/tmp/x.so' } }), /can never be passed/);
  assert.throws(() => validateCommandSpec('x', { cmd: 'true', args: [], run_as: 'root' }), /unprivileged/);
});

test('same uid: /proc/<server>/environ is readable; literal values are redacted, encoded ones are not (why run_as matters)', async () => {
  const sid = await session();
  const r = await run(sid, 'procenv');
  for (const v of Object.values(FAKE)) assert.ok(!r.output_tail.includes(v), 'literal secret values are redacted from output');
  if (!r.output_tail.includes('READ_FAILED')) {
    assert.match(r.output_tail, /\[REDACTED\]/);
    const b = await run(sid, 'procenv_b64');
    const decoded = Buffer.from(b.output_tail.trim(), 'base64').toString();
    // Measured limitation: an encoded copy passes redaction. Recorded, not hidden.
    assert.ok(decoded.includes(FAKE.GITHUB_TOKEN), 'documented: redaction cannot stop an encoded copy when the command runs as the server uid');
  }
  await call('browser_session_close', { session_id: sid });
});

test('run_as a separate uid: cannot read the server environment or its token file', { skip: !hasRunner && 'needs root and the abrtest user' }, async () => {
  const sid = await session();
  const e = await run(sid, 'as_runner_env');
  assert.match(e.output_tail, /^30033|\n?\d+\n/, e.output_tail);
  assert.notEqual(e.execution.uid, 0);
  assert.match(e.output_tail, /READ_FAILED/);
  const b = await run(sid, 'as_runner_b64');
  assert.ok(!Buffer.from(b.output_tail.replace('READ_FAILED', '').trim(), 'base64').toString().includes(FAKE.GITHUB_TOKEN));
  assert.match(b.output_tail, /READ_FAILED/);
  const t = await run(sid, 'as_runner_tokens');
  assert.match(t.output_tail, /READ_FAILED/);
  assert.ok(!t.output_tail.includes('op-fake-token'));
  const tree = await run(sid, 'as_runner_tree');
  assert.equal(tree.timed_out, true);
  assert.equal(tree.execution.limits.nproc, 64);
  await sleep(500);
  assert.equal(survivors(`${marker}d`), 0);
  assert.equal(survivors('sleep 331'), 0);
  await call('browser_session_close', { session_id: sid });
});

test('timeout kills the whole process tree', async () => {
  const sid = await session();
  const r = await run(sid, 'tree');
  assert.equal(r.timed_out, true);
  assert.equal(r.verdict, 'FAIL');
  assert.ok(r.execution.kill_signals.includes('SIGTERM'));
  await sleep(500);
  for (const p of [`${marker}a`, 'sleep 301', 'sleep 302']) assert.equal(survivors(p), 0, `${p} survived the timeout`);
  await call('browser_session_close', { session_id: sid });
});

test('cancelling the session kills a running command tree', async () => {
  const sid = await session();
  const pending = run(sid, 'slow');
  await sleep(1200);
  assert.ok(survivors(`${marker}b`) > 0, 'the command is running');
  await call('browser_session_close', { session_id: sid });
  const r = await pending.catch((e) => ({ error: String(e) }));
  await sleep(2500);
  assert.equal(survivors(`${marker}b`), 0, 'leader killed');
  assert.equal(survivors('sleep 311'), 0, 'background child killed');
  if ('cancelled' in r) assert.equal(r.cancelled, true);
});

test('background jobs left behind by a command that exits are cleaned up', async () => {
  const sid = await session();
  const r = await run(sid, 'leftover');
  assert.equal(r.exit_code, 0);
  await sleep(300);
  assert.equal(survivors(`${marker}c`), 0, 'orphaned background job survived');
  assert.equal(r.execution.group_killed, true);
  await call('browser_session_close', { session_id: sid });
});

test('resource limits are applied by prlimit', async () => {
  const sid = await session();
  const r = await run(sid, 'limits');
  assert.equal(r.execution.limits_enforced_by, 'prlimit');
  assert.match(r.output_tail, /^256$/m, 'RLIMIT_NOFILE');
  assert.match(r.output_tail, /wrote=(?!0)\d+|File size limit exceeded/, `RLIMIT_FSIZE: ${r.output_tail}`);
  await call('browser_session_close', { session_id: sid });
});
