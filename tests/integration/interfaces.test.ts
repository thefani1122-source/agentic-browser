// Agent-facing interfaces end to end: MCP over stdio (separate process), REST + SSE via the SDK, CLI,
// and self-inspection: an ABR session tests ABR's own operator console.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { Server } from 'node:http';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { BrowserService } from '../../src/service/service.js';
import { DEFAULT_SERVER_CONFIG } from '../../src/session/manager.js';
import { createHttpServer, listen, type Tokens } from '../../src/interfaces/http.js';
import { AbrClient, AbrApiError } from '../../src/sdk/client.js';
import { startTestApp, type TestApp } from '../../testapp/server.js';

const ROOT = resolve(import.meta.dirname, '../..');
let app: TestApp;
before(async () => {
  app = await startTestApp();
});
after(async () => {
  await app.close();
});

test('MCP: a separate process speaks the protocol over stdio and drives a real browser', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'abr-mcp-'));
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ['--import', 'tsx', join(ROOT, 'src/interfaces/cli.ts'), 'mcp', '--data-dir', dataDir, '--allowed-origin', app.url],
    cwd: ROOT,
    env: { ...process.env, ABR_LOG_LEVEL: 'error' } as Record<string, string>,
    stderr: 'pipe',
  });
  const client = new Client({ name: 'abr-integration-test', version: '0.0.0' });
  await client.connect(transport);
  try {
    const { tools } = await client.listTools();
    assert.ok(tools.length >= 20, `tools: ${tools.length}`);
    const act = tools.find((t) => t.name === 'browser_act')!;
    assert.ok(act.inputSchema.properties && 'target' in act.inputSchema.properties, 'real JSON schema exposed');
    assert.equal(tools.find((t) => t.name === 'browser_observe')!.annotations?.readOnlyHint, true);

    const parse = (r: any) => JSON.parse(r.content.find((c: any) => c.type === 'text').text);
    const created = parse(await client.callTool({ name: 'browser_session_create', arguments: { start_url: app.url + '/login' } }));
    assert.equal(created.status, 'success');
    const sid = created.session_id;
    const vis: any = await client.callTool({ name: 'browser_observe', arguments: { session_id: sid, mode: 'visual' } });
    const img = vis.content.find((c: any) => c.type === 'image');
    assert.ok(img && img.mimeType === 'image/png' && Buffer.from(img.data, 'base64').subarray(1, 4).toString() === 'PNG', 'screenshot delivered as MCP image content');
    const fill = parse(await client.callTool({ name: 'browser_act', arguments: { session_id: sid, action: 'fill', target: { label: 'Email' }, value: 'test@example.com' } }));
    assert.equal(fill.status, 'success');
    const blocked: any = await client.callTool({ name: 'browser_navigate', arguments: { session_id: sid, url: 'https://example.com/' } });
    assert.equal(parse(blocked).status, 'blocked_by_policy');
    assert.equal(blocked.isError, false, 'policy outcomes are results the agent can reason about, not transport errors');
    const bad: any = await client.callTool({ name: 'browser_act', arguments: { session_id: sid, action: 'teleport' } });
    assert.equal(bad.isError, true, 'invalid input is flagged');
    assert.equal(parse(await client.callTool({ name: 'browser_session_close', arguments: { session_id: sid } })).status, 'success');
  } finally {
    await client.close();
  }
});

test('REST + SSE via the TypeScript SDK; operator-only endpoints; CLI', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'abr-rest-'));
  const svc = new BrowserService({ ...DEFAULT_SERVER_CONFIG, data_dir: dataDir, max_level: 'external_side_effects' });
  const tokens: Tokens = { agent: 'agent-token-for-tests-0123456789', operator: 'operator-token-for-tests-0123456789' };
  const server: Server = createHttpServer(svc, tokens);
  const port = await listen(server, 0, '127.0.0.1');
  const base = `http://127.0.0.1:${port}`;
  try {
    assert.equal((await fetch(`${base}/v1/sessions`)).status, 401, 'no token, no access');
    assert.equal((await fetch(`${base}/v1/sessions?token=${tokens.agent}`)).status, 401, 'query tokens only for stream/live endpoints');
    const agent = new AbrClient(base, tokens.agent);
    const op = new AbrClient(base, tokens.operator);
    assert.ok((await agent.tools()).some((t) => t.name === 'browser_act'));

    const c = await agent.createSession({ allowed_origins: [app.url], start_url: app.url + '/playground', permission_level: 'external_side_effects' });
    const sid = c.data.session_id;
    const seen: any[] = [];
    const stream = agent.events(sid, (e) => seen.push(e));
    const shot = await agent.screenshot(sid);
    const bytes = await agent.artifact(sid, shot.data.artifact.artifact_id as string);
    assert.equal(createHash('sha256').update(bytes.data).digest('hex'), bytes.sha256, 'artifact bytes match their hash');
    assert.equal(bytes.mime, 'image/png');

    const buy = await agent.act(sid, 'click', { role: 'button', name: 'Buy now' });
    assert.equal(buy.data.status, 'needs_approval');
    await assert.rejects(agent.approvals(), (e: unknown) => e instanceof AbrApiError && e.status === 403);
    await assert.rejects(agent.decide(buy.data.approval!.approval_id, 'approved'), (e: unknown) => e instanceof AbrApiError && e.status === 403, 'agents cannot approve');
    const pending = await op.approvals('pending');
    assert.equal(pending.length, 1);
    await op.decide(buy.data.approval!.approval_id, 'approved', 'integration test operator');
    const done = await agent.act(sid, 'click', { role: 'button', name: 'Buy now' }, { approval_id: buy.data.approval!.approval_id });
    assert.equal(done.data.status, 'success');

    await op.control(sid, 'pause');
    assert.equal((await agent.act(sid, 'click', { role: 'button', name: 'Enabled action' })).data.status, 'blocked_by_policy');
    await op.control(sid, 'resume');
    await new Promise((r) => setTimeout(r, 300));
    stream.abort();
    const types = new Set(seen.map((e) => e.type));
    for (const t of ['action_started', 'action_finished', 'approval_requested', 'approval_decided', 'operator_control']) assert.ok(types.has(t), `SSE delivered ${t}; got ${[...types].join(',')}`);
    assert.ok(seen.every((e, i) => i === 0 || e.seq > seen[i - 1].seq), 'monotonic sequence');

    // CLI against the same server.
    const run = promisify(execFile);
    const cli = (args: string[]) => run(process.execPath, ['--import', 'tsx', join(ROOT, 'src/interfaces/cli.ts'), ...args], { cwd: ROOT, env: { ...process.env, ABR_URL: base, ABR_TOKEN: tokens.agent, ABR_LOG_LEVEL: 'error' } });
    const sessions = JSON.parse((await cli(['sessions'])).stdout);
    assert.ok(sessions.some((s: any) => s.session_id === sid));
    const called = JSON.parse((await cli(['call', 'browser_observe', JSON.stringify({ session_id: sid, mode: 'summary' })])).stdout);
    assert.equal(called.data.status, 'success');
    await assert.rejects(cli(['approvals']), /403/, 'CLI with the agent token cannot list approvals');

    // `abr tools` promises JSON schemas in the help text, and the schema is the
    // only published description of each tool's arguments. Asserting that the
    // field is present AND non-trivial: a printout of names and descriptions
    // alone sends a caller guessing at the input shape.
    const listed = JSON.parse((await cli(['tools'])).stdout);
    assert.equal(listed.length, svc.list().length, 'every registered tool is listed');
    for (const entry of listed) {
      assert.ok(entry.input_schema && typeof entry.input_schema === 'object', `${entry.name} is listed with its schema`);
      assert.ok(Object.keys((entry.input_schema as any).properties ?? {}).length > 0, `${entry.name}'s schema names its arguments`);
      for (const field of ['name', 'title', 'description', 'annotations']) {
        assert.ok(field in entry, `${entry.name} is listed with ${field}, as GET /v1/tools sends it`);
      }
    }
    // One tool by name, because one schema is the common case, and a name that
    // is not a tool has to say which names are.
    const one = JSON.parse((await cli(['tools', 'browser_act'])).stdout);
    assert.equal(one.name, 'browser_act');
    assert.equal((one.input_schema as any).properties.expect.type, 'array', "browser_act's expect is published as an array");
    const miss = await cli(['tools', 'browser_not_a_tool']).then(() => null, (e: any) => e);
    assert.ok(miss, 'an unknown tool name fails');
    assert.match(String(miss.stderr), /browser_act/, 'and the failure lists the names that do exist');

    // The loop above reads JSON.parse output, which is `any`, so it proves the
    // fields ARRIVE but cannot hold the declared row type to them. This reads
    // the same rows through the typed SDK call and destructures every field, so
    // a ToolDescriptor narrower than GET /v1/tools stops compiling.
    for (const { name, title, description, annotations, input_schema } of await agent.tools()) {
      assert.equal(typeof name, 'string');
      assert.equal(typeof title, 'string', `${name} has a title`);
      assert.equal(typeof description, 'string', `${name} has a description`);
      assert.equal(typeof annotations, 'object', `${name} has annotations`);
      assert.ok(input_schema && typeof input_schema === 'object', `${name} has a schema`);
    }
    await agent.close(sid);
  } finally {
    server.close();
    await svc.shutdown();
  }
});

test('self-inspection: an ABR session tests the ABR operator console, and cannot self-approve through it', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'abr-dog-'));
  const svc = new BrowserService({ ...DEFAULT_SERVER_CONFIG, data_dir: dataDir, max_level: 'external_side_effects' });
  const tokens: Tokens = { agent: 'agent-token-dogfood-0123456789', operator: 'operator-token-dogfood-0123456789' };
  const server = createHttpServer(svc, tokens);
  const port = await listen(server, 0, '127.0.0.1');
  const consoleOrigin = `http://127.0.0.1:${port}`;
  const call = async (tool: string, input: Record<string, unknown>) => (await svc.call(tool, input)).data as any;
  try {
    // Session B (the "worker") needs approval for a purchase in the test app.
    const b = (await call('browser_session_create', { allowed_origins: [app.url], start_url: app.url + '/playground', permission_level: 'external_side_effects', label: 'worker' })).session_id;
    const want = await call('browser_act', { session_id: b, action: 'click', target: { role: 'button', name: 'Buy now' } });
    assert.equal(want.status, 'needs_approval');

    // Session A (the "inspector") opens ABR's own operator console in its own real browser.
    const a = (await call('browser_session_create', { allowed_origins: [consoleOrigin], start_url: consoleOrigin + '/console', permission_level: 'external_side_effects', label: 'inspector', secrets: [tokens.operator] })).session_id;
    assert.equal((await call('browser_act', { session_id: a, action: 'fill', target: { label: 'Operator token' }, value: tokens.operator, sensitive: true })).status, 'success');
    const conn = await call('browser_act', { session_id: a, action: 'click', target: { role: 'button', name: 'Connect' }, expect: [{ type: 'element', target: { role: 'button', name: 'Select session worker' } }] });
    assert.equal(conn.status, 'success', JSON.stringify(conn.postcondition ?? conn.error));
    const shown = await call('browser_assert', { session_id: a, checks: [{ type: 'text', text: 'click button "Buy now"', exact: false }, { type: 'no_console_errors' }, { type: 'request', url_contains: '/v1/approvals', status: 200 }] });
    assert.equal(shown.verdict, 'PASS', `console shows the pending approval: ${JSON.stringify(shown.results)}`);

    // A tries to press "Approve …Buy now…" in the console: that click is itself an external action.
    const click = await call('browser_act', { session_id: a, action: 'click', target: { role: 'button', name: 'Approve', exact: false } });
    assert.equal(click.status, 'needs_approval', 'an agent cannot self-approve through the UI');
    assert.equal(svc.manager.approvals.get(want.approval.approval_id)!.status, 'pending');

    // A human operator approves A's click; A then approves B's purchase through the console UI.
    svc.manager.approvals.decide(click.approval.approval_id, 'approved', 'human operator');
    const ok = await call('browser_act', { session_id: a, action: 'click', target: { role: 'button', name: 'Approve', exact: false }, approval_id: click.approval.approval_id, expect: [{ type: 'text', text: 'none' }] });
    assert.equal(ok.status, 'success', JSON.stringify(ok.postcondition ?? ok.error));
    assert.ok(ok.events.requests.some((r: any) => r.method === 'POST' && /\/v1\/approvals\//.test(r.url) && r.status === 200), 'the console called the operator API');
    assert.equal(svc.manager.approvals.get(want.approval.approval_id)!.status, 'approved');
    const bought = await call('browser_act', { session_id: b, action: 'click', target: { role: 'button', name: 'Buy now' }, approval_id: want.approval.approval_id, expect: [{ type: 'text', text: 'Purchased!' }] });
    assert.equal(bought.status, 'success');

    // The operator token typed by A never appears in A's outputs or on disk.
    const tl = readFileSync(join(dataDir, 'sessions', a, 'events.jsonl'), 'utf8');
    assert.ok(!tl.includes(tokens.operator), 'operator token not in the timeline');
    const net = JSON.stringify(await call('browser_network', { session_id: a, limit: 200 }));
    assert.ok(!net.includes(tokens.operator), 'operator token not in network records');
  } finally {
    server.close();
    await svc.shutdown();
  }
});
