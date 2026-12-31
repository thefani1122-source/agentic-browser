// Generates docs/tool-reference.md from the live tool registry (descriptions + JSON Schemas).
// Run: npx tsx scripts/gen-tool-reference.ts
import { writeFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { BrowserService } from '../src/service/service.js';
import { DEFAULT_SERVER_CONFIG } from '../src/session/manager.js';

const EXAMPLES: Record<string, unknown> = {
  browser_session_create: { allowed_origins: ['http://127.0.0.1:4300'], start_url: 'http://127.0.0.1:4300/login', permission_level: 'interact', acceptance_criteria: ['Valid login reaches the dashboard'] },
  browser_navigate: { session_id: 'sess_…', url: 'http://127.0.0.1:4300/playground' },
  browser_observe: { session_id: 'sess_…', mode: 'interactive', max_elements: 80 },
  browser_find: { session_id: 'sess_…', description: 'sign in button' },
  browser_inspect_element: { session_id: 'sess_…', target: { label: 'Email' } },
  browser_screenshot: { session_id: 'sess_…', kind: 'viewport' },
  browser_act: { session_id: 'sess_…', action: 'click', target: { role: 'button', name: 'Sign in' }, expect: [{ type: 'url', contains: '/app' }, { type: 'text', text: 'Signed in as' }] },
  browser_wait: { session_id: 'sess_…', for: 'request', url_contains: '/api/reports', timeout_ms: 5000 },
  browser_emulate: { session_id: 'sess_…', device: 'iPhone 13' },
  browser_network: { session_id: 'sess_…', op: 'list', failed_only: true },
  browser_console: { session_id: 'sess_…', level: 'error' },
  browser_trace: { session_id: 'sess_…', op: 'metrics' },
  browser_storage_inspect: { session_id: 'sess_…' },
  browser_extract: { session_id: 'sess_…', include: ['headings', 'forms'] },
  browser_assert: { session_id: 'sess_…', criterion_id: 'c1', checks: [{ type: 'text', text: 'Signed in as' }, { type: 'no_failed_requests' }] },
  browser_criterion: { session_id: 'sess_…', criterion_id: 'c2', status: 'BLOCKED', note: 'Needs a staging account with reports data' },
  browser_artifacts: { session_id: 'sess_…', op: 'get', artifact_id: 'art_…' },
  browser_report: { session_id: 'sess_…', format: 'markdown' },
  browser_files: { session_id: 'sess_…', op: 'stage', name: 'note.txt', content_text: 'hello' },
  browser_events: { session_id: 'sess_…', since_seq: 0, limit: 50 },
  browser_diagnostics: { session_id: 'sess_…', op: 'run', connector: 'commands', command: 'unit' },
  browser_batch: { session_id: 'sess_…', steps: [{ tool: 'browser_act', input: { action: 'fill', target: { label: 'Email' }, value: 'test@example.com' } }, { tool: 'browser_act', input: { action: 'fill', target: { label: 'Password' }, value: '…' } }] },
  browser_tabs: { session_id: 'sess_…', op: 'list' },
};

const svc = new BrowserService({ ...DEFAULT_SERVER_CONFIG, data_dir: mkdtempSync(join(tmpdir(), 'abr-doc-')) });
let md = `# Tool reference\n\nGenerated from the live tool registry by \`npx tsx scripts/gen-tool-reference.ts\` — do not edit by hand.\nThe same ${svc.list().length} tools are exposed identically over MCP (\`abr mcp --tools=all\`), REST (\`POST /v1/tools/<name>\`), the TypeScript SDK (\`AbrClient.call\`) and the CLI (\`abr call <name> '<json>'\`).\n\nEvery result has a \`status\`: \`success\`, \`failed\`, \`blocked_by_policy\`, \`needs_approval\`, \`unsupported\`, \`timed_out\`, \`ambiguous_target\`, \`stale_element_reference\` or \`partially_completed\`, and on anything but success an \`error\` with \`code\`, \`message\` and usually a \`hint\`. Text that came from a web page is labelled \`trust.page_content: "untrusted"\`.\n\n## Targets\n\nUse exactly one strategy per target: \`{role, name}\` (preferred), \`{label}\`, \`{placeholder}\`, \`{test_id}\`, \`{text}\`, \`{ref}\` (an \`element_id\` from observe/find), \`{css}\`, or \`{x, y, screenshot_id}\` (coordinates bound to a fresh viewport screenshot). Optional: \`exact\`, \`frame\`, \`nth\`. Several visible matches return \`ambiguous_target\` with candidates instead of guessing.\n\n## Index\n\n${svc.list().map((t) => `- [\`${t.name}\`](#${t.name}) — ${t.title}`).join('\n')}\n`;
for (const t of svc.list()) {
  const schema = z.toJSONSchema(t.schema, { io: 'input' }) as { properties?: Record<string, any>; required?: string[] };
  const ann = Object.entries(t.annotations).filter(([, v]) => v).map(([k]) => k).join(', ');
  md += `\n## ${t.name}\n\n**${t.title}**${ann ? ` · _${ann}_` : ''}\n\n${t.description}\n\n| Parameter | Required | Description |\n|---|---|---|\n`;
  for (const [k, v] of Object.entries(schema.properties ?? {})) {
    const type = v.enum ? v.enum.map((e: string) => `\`${e}\``).join(' \\| ') : v.type ?? (v.anyOf ? 'union' : v.oneOf ? 'union' : 'object');
    md += `| \`${k}\` | ${(schema.required ?? []).includes(k) ? 'yes' : ''} | ${type}${v.description ? ` — ${String(v.description).replace(/\|/g, '\\|').replace(/\n/g, ' ')}` : ''} |\n`;
  }
  if (EXAMPLES[t.name]) md += `\nExample:\n\n\`\`\`json\n${JSON.stringify(EXAMPLES[t.name], null, 2)}\n\`\`\`\n`;
}
writeFileSync(new URL('../docs/tool-reference.md', import.meta.url), md);
console.log(`wrote docs/tool-reference.md (${svc.list().length} tools)`);
await svc.shutdown();
