import { SCHEMA_VERSION, type Verdict } from '../contracts/types.js';
import type { Session } from '../session/session.js';
import { nowIso } from '../util/ids.js';

/**
 * Evidence-linked session report (spec §8, §17). Every criterion's verdict points to evidence;
 * absent integrations and uninspected layers are listed explicitly.
 */
export interface IntegrationStatus {
  id: string;
  kind: string;
  connected: boolean;
  note: string;
}

const ASSURANCE = {
  action_executed: 'the browser accepted the input',
  visible_outcome: 'an assertion observed the expected UI state',
  browser_behavior: 'an assertion observed the expected navigation/request/response/storage',
  application_behavior: 'a connected integration (tests, logs, database) confirmed the effect',
};

export function buildReport(session: Session, integrations: IntegrationStatus[]): { report: Record<string, unknown>; markdown: string } {
  const actions = session.timeline.all().filter((e) => e.type === 'action_finished');
  const failedActions = actions.filter((e) => e.data.status !== 'success');
  const pageErrors = session.consoleLog.filter((c) => c.source === 'page_error');
  const consoleErrors = session.consoleLog.filter((c) => c.level === 'error' && c.source !== 'page_error');
  const failedRequests = session.network.filter((r) => r.finished && (r.failure || (r.status ?? 0) >= 400) && !r.blocked_by_policy);
  const policyBlocks = session.timeline.all().filter((e) => e.type === 'policy_block' || e.type === 'policy_violation');
  const approvals = session.approvals.list({ session_id: session.id });
  const assertions = session.evidence.filter((e) => e.source === 'assertion');

  const criteria = session.criteria.map((c) => {
    const refs = c.evidence_refs.map((id) => session.evidence.find((e) => e.evidence_id === id)).filter(Boolean);
    let assurance = 'none';
    if (refs.some((e) => e!.source === 'test_runner' || e!.source === 'integration')) assurance = 'application_behavior';
    else if (refs.some((e) => e!.source === 'assertion' && ['request', 'response_json', 'storage', 'download', 'url', 'no_failed_requests'].includes(e!.kind))) assurance = 'browser_behavior';
    else if (refs.some((e) => e!.source === 'assertion')) assurance = 'visible_outcome';
    return { ...c, assurance_level: assurance, evidence: refs.map((e) => ({ evidence_id: e!.evidence_id, source: e!.source, kind: e!.kind, summary: e!.summary, artifact_id: e!.artifact_id })) };
  });

  const counts: Record<Verdict, number> = { PASS: 0, FAIL: 0, BLOCKED: 0, 'NOT TESTED': 0, INCONCLUSIVE: 0 };
  for (const c of criteria) counts[c.status]++;
  let overall: string;
  if (criteria.length === 0) overall = 'NO CRITERIA DEFINED (exploratory session; no pass/fail claim)';
  else if (counts.FAIL > 0) overall = 'FAIL';
  else if (counts.PASS === criteria.length) overall = 'PASS';
  else overall = 'INCOMPLETE (some criteria are blocked, not tested or inconclusive)';

  const connected = integrations.filter((i) => i.connected);
  const limitations = [
    ...integrations.filter((i) => !i.connected).map((i) => `${i.kind}: not connected — ${i.note}`),
    'Browser evidence cannot prove server-side persistence or business correctness unless an application-level integration supplied evidence.',
    ...(session.browser?.engine === 'chromium' ? [] : ['CDP diagnostics (browser log, lifecycle, performance) were unavailable on this engine.']),
  ];
  if (!connected.some((i) => i.kind === 'database')) limitations.unshift('Database not connected: no claim about stored data is made.');
  if (!connected.some((i) => i.kind === 'server_logs')) limitations.unshift('Server logs not available: backend errors are only visible through HTTP responses.');

  const report = {
    schema_version: SCHEMA_VERSION,
    generated_at: nowIso(),
    session_id: session.id,
    task_id: session.taskId,
    overall,
    verdict_counts: counts,
    environment: {
      engine: session.browser?.engine,
      browser_version: session.browser?.version,
      provider: session.capabilities?.provider,
      mode: session.capabilities?.mode,
      os: `${process.platform} ${process.arch}`,
      node: process.version,
      viewport: session.opts.viewport ?? (session.opts.device ? `device:${session.opts.device}` : '1280x800'),
      locale: session.opts.locale ?? 'default',
      timezone: session.opts.timezone ?? 'default',
      permission_level: session.policy.config.level,
      allowed_origins: session.policy.config.allowed_origins,
      side_effect_policy: session.policy.config.side_effect_policy,
    },
    assurance_levels: ASSURANCE,
    criteria,
    activity: {
      actions: actions.length,
      failed_or_blocked_actions: failedActions.map((e) => ({ action_id: e.action_id, action: e.data.action, status: e.data.status, error: e.data.error, target: e.data.target })),
      assertions: { total: assertions.length, pass: assertions.filter((a) => a.assertion?.status === 'PASS').length, fail: assertions.filter((a) => a.assertion?.status === 'FAIL').length },
      artifacts: session.artifacts.list().map((a) => ({ artifact_id: a.artifact_id, kind: a.kind, bytes: a.bytes, sha256: a.sha256 })),
    },
    unresolved: {
      page_errors: pageErrors.slice(-10).map((e) => ({ text: e.text, tab_id: e.tab_id, action_id: e.action_id })),
      console_errors: consoleErrors.slice(-10).map((e) => ({ text: e.text, source: e.source })),
      failed_requests: failedRequests.slice(-15).map((r) => ({ request_id: r.request_id, method: r.method, url: r.url, status: r.status, failure: r.failure })),
      policy_blocks: policyBlocks.slice(-10).map((e) => e.data),
      approvals: approvals.map((a) => ({ approval_id: a.approval_id, status: a.status, summary: a.summary })),
    },
    integrations,
    limitations,
  };

  const md: string[] = [];
  md.push(`# Session report — ${session.taskId}`, '');
  md.push(`**Overall:** ${overall}  `, `**Session:** ${session.id}  `, `**Browser:** ${report.environment.engine} ${report.environment.browser_version} (${report.environment.mode?.headless ? 'headless' : 'headed'}, ${report.environment.mode?.profile})  `, `**Policy:** ${report.environment.permission_level}, origins ${report.environment.allowed_origins.join(', ')}`, '');
  md.push('## Acceptance criteria', '', '| ID | Criterion | Status | Assurance | Evidence |', '|---|---|---|---|---|');
  for (const c of criteria) md.push(`| ${c.id} | ${c.text.replace(/\|/g, '\\|')} | **${c.status}** | ${c.assurance_level} | ${c.evidence.map((e) => `${e.evidence_id}${e.artifact_id ? ` (${e.artifact_id})` : ''}: ${e.summary.replace(/\|/g, '\\|')}`).join('<br>') || '—'}${c.note ? `<br>note: ${c.note}` : ''} |`);
  if (!criteria.length) md.push('| — | No acceptance criteria were supplied | — | — | — |');
  md.push('', '## Unresolved issues', '');
  md.push(`- Failed/blocked actions: ${failedActions.length}`, `- Uncaught page errors: ${pageErrors.length}`, `- Console errors: ${consoleErrors.length}`, `- Failed requests: ${failedRequests.length}`, `- Policy blocks: ${policyBlocks.length}`);
  for (const e of report.unresolved.page_errors.slice(0, 5)) md.push(`  - page error: ${e.text}`);
  for (const r of report.unresolved.failed_requests.slice(0, 5)) md.push(`  - ${r.method} ${r.url} → ${r.status ?? r.failure}`);
  md.push('', '## Integrations', '');
  for (const i of integrations) md.push(`- ${i.kind} (${i.id}): ${i.connected ? 'connected' : 'not connected'} — ${i.note}`);
  md.push('', '## Limitations', '', ...limitations.map((l) => `- ${l}`), '');
  return { report, markdown: md.join('\n') };
}
