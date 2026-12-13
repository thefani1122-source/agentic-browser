import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AbrError } from '../contracts/types.js';
import type { IntegrationStatus } from '../evidence/report.js';
import type { Session } from '../session/session.js';
import { truncate } from '../util/ids.js';
import { DatabaseConnector, DeploymentConnector, LogConnector, MetricsConnector, TracingConnector, type ConnectorsConfig } from './observability.js';
import { redactValues, runCommand, serverSecretValues, validateCommandSpec, type CommandSpec } from './command-runner.js';

/**
 * Optional diagnostic integrations (spec §10). Each connector declares what it can see and its
 * permission scope. The command runner is here; logs, database, tracing, metrics and deployment
 * health are in observability.ts. Unconfigured connectors report connected:false so reports state
 * plainly that those layers were not inspected.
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
 * cannot supply the executable, arguments or environment. No shell is used. Execution hardening
 * (empty environment, process-group kill, private run directory, resource limits, optional
 * separate uid, output redaction) lives in command-runner.ts. The exit code becomes evidence.
 */
export class CommandRunnerConnector implements DiagnosticConnector {
  id = 'commands';
  kind = 'test_runner' as const;
  constructor(private commands: Record<string, CommandSpec>) {
    for (const [name, c] of Object.entries(commands)) validateCommandSpec(name, c);
  }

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
    const ac = new AbortController();
    session.runningCommands.add(ac);
    const secrets = serverSecretValues();
    let r;
    try {
      r = await runCommand(c, {
        runDir: mkdtempSync(join(tmpdir(), 'abr-run-')),
        signal: ac.signal,
        redact: (s) => session.redactor.text(redactValues(s, secrets)),
      });
    } finally {
      session.runningCommands.delete(ac);
    }
    const art = session.artifacts.put(Buffer.from(r.output), { kind: 'command_output', mime: 'text/plain', description: `${op}: ${c.cmd} ${c.args.join(' ')}` });
    const passed = r.exit_code === 0 && !r.timed_out && !r.cancelled;
    const ev = session.addEvidence({
      source: 'test_runner',
      kind: `command:${op}`,
      artifact_id: art.artifact_id,
      sha256: art.sha256,
      assertion: { status: passed ? 'PASS' : 'FAIL', check: { command: op }, observed: { exit_code: r.exit_code, signal: r.signal, timed_out: r.timed_out, cancelled: r.cancelled, execution: r.execution } },
      summary: `${passed ? 'PASS' : 'FAIL'}: command "${op}" exited ${r.exit_code}${r.timed_out ? ' (timed out; process group killed)' : ''}${r.cancelled ? ' (cancelled; process group killed)' : ''}`,
    });
    session.timeline.append('integration_run', { connector: this.id, op, exit_code: r.exit_code, timed_out: r.timed_out, cancelled: r.cancelled, evidence_id: ev.evidence_id });
    return {
      command: op,
      exit_code: r.exit_code,
      signal: r.signal,
      timed_out: r.timed_out,
      cancelled: r.cancelled,
      duration_ms: r.duration_ms,
      output_tail: truncate(r.output.slice(-3000), 3000),
      output_truncated: r.output_truncated,
      execution: r.execution,
      artifact_id: art.artifact_id,
      evidence_id: ev.evidence_id,
      verdict: passed ? 'PASS' : 'FAIL',
    };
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

export function defaultConnectors(commands: Record<string, CommandSpec>, cfg: ConnectorsConfig = {}): DiagnosticConnector[] {
  const metrics = cfg.metrics && (cfg.metrics.prometheus_url || cfg.metrics.scrape_targets) ? new MetricsConnector(cfg.metrics) : undefined;
  return [
    new CommandRunnerConnector(commands),
    cfg.logs && Object.keys(cfg.logs.sources ?? {}).length ? new LogConnector(cfg.logs) : new NotConnected('server-logs', 'server_logs', 'not configured (connectors.logs.sources)'),
    cfg.tracing ? new TracingConnector(cfg.tracing) : new NotConnected('tracing', 'tracing', 'not configured (connectors.tracing: otlp_file or jaeger)'),
    metrics ?? new NotConnected('metrics', 'metrics', 'not configured (connectors.metrics: prometheus_url or scrape_targets)'),
    cfg.database ? new DatabaseConnector(cfg.database) : new NotConnected('database', 'database', 'not configured (connectors.database: sqlite or postgres, read-only)'),
    cfg.deployment && Object.keys(cfg.deployment.targets ?? {}).length ? new DeploymentConnector(cfg.deployment) : new NotConnected('deployment', 'deployment', 'not configured (connectors.deployment.targets)'),
  ];
}
