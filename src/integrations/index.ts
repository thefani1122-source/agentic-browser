import { spawn } from 'node:child_process';
import { AbrError } from '../contracts/types.js';
import type { IntegrationStatus } from '../evidence/report.js';
import type { Session } from '../session/session.js';
import { truncate } from '../util/ids.js';

/**
 * Optional diagnostic integrations (spec §10). Each connector declares what it can see and its
 * permission scope. Only the command runner is implemented; the others are declared so reports can
 * state plainly that those layers were not inspected.
 */
export interface DiagnosticConnector {
  id: string;
  kind: 'test_runner' | 'server_logs' | 'tracing' | 'metrics' | 'database' | 'deployment' | 'app_debug';
  status(): IntegrationStatus;
  operations(): string[];
  run(session: Session, op: string, params: Record<string, unknown>): Promise<Record<string, unknown>>;
}

/**
 * Runs operator-allow-listed commands (e.g. `npm test`). The agent can only choose a name; it
 * cannot supply the executable or arguments. No shell is used. Output is redacted, truncated and
 * stored as an artifact with the exit code as evidence.
 */
export class CommandRunnerConnector implements DiagnosticConnector {
  id = 'commands';
  kind = 'test_runner' as const;
  constructor(private commands: Record<string, { cmd: string; args: string[]; cwd?: string; timeout_ms?: number }>) {}

  status(): IntegrationStatus {
    const names = Object.keys(this.commands);
    return names.length
      ? { id: this.id, kind: this.kind, connected: true, note: `allow-listed commands: ${names.join(', ')}` }
      : { id: this.id, kind: this.kind, connected: false, note: 'no commands allow-listed (server flag --allow-command name=cmd)' };
  }

  operations(): string[] {
    return Object.keys(this.commands);
  }

  async run(session: Session, op: string): Promise<Record<string, unknown>> {
    const c = this.commands[op];
    if (!c) throw new AbrError('BLOCKED_BY_POLICY', `Command "${op}" is not on the operator allow-list`, { hint: `Allowed: ${Object.keys(this.commands).join(', ') || 'none'}` });
    if (!session.policy.allows('mutation')) throw new AbrError('PERMISSION_LEVEL', 'Running test commands needs permission level "test_mutation"');
    const started = Date.now();
    const timeout = c.timeout_ms ?? 120_000;
    const { code, out, timedOut } = await new Promise<{ code: number | null; out: string; timedOut: boolean }>((resolveP) => {
      const child = spawn(c.cmd, c.args, { cwd: c.cwd, shell: false, env: { ...process.env, ABR_AGENT_TOKEN: '', ABR_OPERATOR_TOKEN: '', ABR_ARTIFACT_KEY: '' } });
      let buf = '';
      const add = (d: Buffer) => {
        if (buf.length < 2_000_000) buf += d.toString();
      };
      child.stdout.on('data', add);
      child.stderr.on('data', add);
      let timedOutFlag = false;
      const t = setTimeout(() => {
        timedOutFlag = true;
        child.kill('SIGKILL');
      }, timeout);
      child.on('close', (code) => {
        clearTimeout(t);
        resolveP({ code, out: buf, timedOut: timedOutFlag });
      });
      child.on('error', (e) => {
        clearTimeout(t);
        resolveP({ code: -1, out: `spawn error: ${e.message}`, timedOut: false });
      });
    });
    const redacted = session.redactor.text(out);
    const art = session.artifacts.put(Buffer.from(redacted), { kind: 'command_output', mime: 'text/plain', description: `${op}: ${c.cmd} ${c.args.join(' ')}` });
    const passed = code === 0 && !timedOut;
    const ev = session.addEvidence({
      source: 'test_runner',
      kind: `command:${op}`,
      artifact_id: art.artifact_id,
      sha256: art.sha256,
      assertion: { status: passed ? 'PASS' : 'FAIL', check: { command: op }, observed: { exit_code: code, timed_out: timedOut } },
      summary: `${passed ? 'PASS' : 'FAIL'}: command "${op}" exited ${code}${timedOut ? ' (timed out)' : ''}`,
    });
    session.timeline.append('integration_run', { connector: this.id, op, exit_code: code, evidence_id: ev.evidence_id });
    return { command: op, exit_code: code, timed_out: timedOut, duration_ms: Date.now() - started, output_tail: truncate(redacted.slice(-3000), 3000), artifact_id: art.artifact_id, evidence_id: ev.evidence_id, verdict: passed ? 'PASS' : 'FAIL' };
  }
}

class NotConnected implements DiagnosticConnector {
  constructor(
    public id: string,
    public kind: DiagnosticConnector['kind'],
    private note: string,
  ) {}
  status(): IntegrationStatus {
    return { id: this.id, kind: this.kind, connected: false, note: this.note };
  }
  operations(): string[] {
    return [];
  }
  async run(): Promise<Record<string, unknown>> {
    throw new AbrError('UNSUPPORTED', `${this.kind} integration is not connected in this deployment`);
  }
}

export function defaultConnectors(commands: Record<string, { cmd: string; args: string[]; cwd?: string; timeout_ms?: number }>): DiagnosticConnector[] {
  return [
    new CommandRunnerConnector(commands),
    new NotConnected('server-logs', 'server_logs', 'no log connector implemented/configured'),
    new NotConnected('tracing', 'tracing', 'no distributed tracing connector implemented/configured'),
    new NotConnected('metrics', 'metrics', 'no metrics connector implemented/configured'),
    new NotConnected('database', 'database', 'no read-only database connector implemented/configured'),
    new NotConnected('deployment', 'deployment', 'no deployment/health connector implemented/configured'),
  ];
}
