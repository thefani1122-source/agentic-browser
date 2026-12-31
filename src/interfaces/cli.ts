#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { tmpdir, userInfo } from 'node:os';
import { join, resolve } from 'node:path';
import { readFileSync } from 'node:fs';
import { BrowserService } from '../service/service.js';
import { DEFAULT_SERVER_CONFIG, type ServerConfig } from '../session/manager.js';
import type { WriteGuardMode } from '../session/session.js';
import { PERMISSION_LEVELS, type PermissionLevel } from '../contracts/types.js';
import { assertTransportSafe, createHttpServer, listen, loadOrCreateTokens, type HttpOptions } from './http.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { AgentBrowser } from '../agent/tools.js';
import { createAgentMcpServer, runMcpStdio } from './mcp.js';
import { AbrClient } from '../sdk/client.js';
import { productionFailures, staticChecks, verifyChromiumSandbox } from '../isolation/probe.js';
import { probeEngines } from '../provider/playwright.js';
import { parseOriginEntry } from '../policy/network.js';

const HELP = `abr — Agentic Browser Runtime

Server commands
  abr serve   [--port 8787] [--host 127.0.0.1] [server options]   REST + SSE API and operator console
  abr mcp     [--app DIR] [--start CMD] [--log FILE] [server options]
                                                                   MCP over stdio for coding agents: 6 tools, plain text
  abr mcp --tools=all [--console-port N] [server options]          the 26 detailed tools (JSON), for regulated use
  abr testapp [--port 4300] [--other-port 4301]                    controlled test application
  abr doctor                                                       check which browser engines can launch
  abr doctor --isolation [server flags]                            verify OS isolation (sandbox, uid, limits, keys)

Client commands (talk to a running 'abr serve'; --url/ABR_URL, --token/ABR_TOKEN)
  abr tools                         list tools with JSON schemas
  abr call <tool> [json|@file]      call one tool, print the JSON result
  abr sessions                      list sessions
  abr approvals                     list pending approvals          (operator token)
  abr approve <approval_id> [--note text]                           (operator token)
  abr reject  <approval_id> [--note text]                           (operator token)
  abr control <session_id> pause|resume|cancel                      (operator token)

Options of 'abr mcp'
  --app DIR                 the project: its app is started from here, its source lines are shown (default: current directory)
  --start CMD               command that starts the app (repeatable: backend and frontend). Default: package.json dev, start or serve
  --log FILE                log file of a server you run yourself (repeatable)

Server options
  --data-dir DIR            where sessions, artifacts and tokens live (default .abr-data)
  --headed                  show the browser window
  --max-level LEVEL         ceiling: observe|interact|test_mutation|external_side_effects (default test_mutation)
  --allowed-origin ORIGIN   default origin for sessions that do not set one (repeatable; default *). A private or
                            loopback origin given here is an operator grant (same as --private-origin)
  --max-origin ORIGIN       public network maximum for every session (repeatable; default *)
  --private-origin ORIGIN   exact origin that may reach private/loopback addresses (repeatable; operator grant)
  --no-operator-grants      refuse runtime task grants (POST /v1/grants)
  --dns-server IP[:PORT]    resolve with these DNS servers instead of the system resolver (repeatable)
  --chromium-sandbox        keep Chromium's OS sandbox on (needs a non-root user; required by --profile production)
  --profile production      refuse to start unless every required isolation check passes (abr doctor --isolation)
  --write-guard <mode>      writes (POST/PUT/PATCH/DELETE) to non-test origins: "actions" (default, but "off" for the 6 tools: held during
                            agent actions until a human approves), "strict" (also outside actions), "off" (labels only)
  --test-origin ORIGIN      origin whose data is disposable test data (repeatable)
  --allow-command NAME=CMD  register a test command connector, e.g. unit="npm test" (repeatable)
  --tls-cert FILE --tls-key FILE  serve HTTPS (required for a non-loopback --host unless --behind-tls-proxy)
  --behind-tls-proxy        a trusted reverse proxy terminates TLS; requests without X-Forwarded-Proto: https are refused
  --command-config FILE     JSON map of command name to {cmd, args, cwd, env, inherit_env, run_as, limits,
                            timeout_ms}. Commands start from an empty environment; only inherit_env passes through.
  --connectors-config FILE  JSON ConnectorsConfig: logs, database (read-only), tracing, metrics, deployment
                            health (see docs/connectors.md). Credentials are named by env var, never inline.
  --allow-cdp-connect       allow sessions to attach to an existing CDP endpoint (off by default)
  --allow-sensitive-data    allow sessions to request unredacted values (off by default)
  --max-sessions N          concurrent session limit (default 8)
  --retention-hours N       delete session data older than N hours (default 24)
`;

const { values: opt, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    port: { type: 'string' },
    'other-port': { type: 'string' },
    host: { type: 'string' },
    'console-port': { type: 'string' },
    tools: { type: 'string' },
    app: { type: 'string' },
    start: { type: 'string', multiple: true },
    log: { type: 'string', multiple: true },
    'data-dir': { type: 'string' },
    headed: { type: 'boolean' },
    'max-level': { type: 'string' },
    'allowed-origin': { type: 'string', multiple: true },
    'max-origin': { type: 'string', multiple: true },
    'private-origin': { type: 'string', multiple: true },
    'no-operator-grants': { type: 'boolean' },
    'dns-server': { type: 'string', multiple: true },
    'chromium-sandbox': { type: 'boolean' },
    'write-guard': { type: 'string' },
    'test-origin': { type: 'string', multiple: true },
    'allow-command': { type: 'string', multiple: true },
    'command-config': { type: 'string' },
    'connectors-config': { type: 'string' },
    'tls-cert': { type: 'string' },
    'tls-key': { type: 'string' },
    'behind-tls-proxy': { type: 'boolean' },
    profile: { type: 'string' },
    isolation: { type: 'boolean' },
    'allow-cdp-connect': { type: 'boolean' },
    'allow-sensitive-data': { type: 'boolean' },
    'max-sessions': { type: 'string' },
    'retention-hours': { type: 'string' },
    url: { type: 'string' },
    token: { type: 'string' },
    note: { type: 'string' },
    help: { type: 'boolean', short: 'h' },
  },
});

function serverConfig(): ServerConfig {
  const lvl = (opt['max-level'] ?? DEFAULT_SERVER_CONFIG.max_level) as PermissionLevel;
  if (!PERMISSION_LEVELS.includes(lvl)) fail(`--max-level must be one of ${PERMISSION_LEVELS.join(', ')}`);
  const commands: ServerConfig['commands'] = {};
  for (const c of opt['allow-command'] ?? []) {
    const i = c.indexOf('=');
    if (i <= 0) fail(`--allow-command expects NAME=COMMAND, got "${c}"`);
    const parts = c.slice(i + 1).trim().split(/\s+/);
    commands[c.slice(0, i)] = { cmd: parts[0], args: parts.slice(1), cwd: process.cwd() };
  }
  if (opt['command-config']) {
    // {"unit": {"cmd": "npm", "args": ["test"], "cwd": "/srv/app", "inherit_env": ["NODE_ENV"],
    //           "env": {"API_URL": "http://localhost:3000"}, "run_as": "abr-runner", "limits": {"cpu_s": 300}}}
    const file = JSON.parse(readFileSync(resolve(String(opt['command-config'])), 'utf8')) as ServerConfig['commands'];
    for (const [name, spec] of Object.entries(file)) commands[name] = { ...spec, args: spec.args ?? [] };
  }
  // Origins named on the command line come from the operator. Private ones become private grants.
  const defaults = opt['allowed-origin'] ?? DEFAULT_SERVER_CONFIG.default_allowed_origins;
  const isPrivate = (o: string) => {
    try {
      return parseOriginEntry(o, '--allowed-origin').privateSyntax;
    } catch (e) {
      fail((e as Error).message);
    }
  };
  const privateOrigins = [...new Set([...(opt['private-origin'] ?? []), ...defaults.filter(isPrivate)])];
  return {
    ...DEFAULT_SERVER_CONFIG,
    data_dir: resolve(opt['data-dir'] ?? process.env.ABR_DATA_DIR ?? DEFAULT_SERVER_CONFIG.data_dir),
    headless: !opt.headed,
    max_level: lvl,
    allowed_origins: opt['max-origin'] ?? DEFAULT_SERVER_CONFIG.allowed_origins,
    private_origins: privateOrigins,
    allow_operator_grants: !opt['no-operator-grants'],
    dns_servers: opt['dns-server'],
    chromium_sandbox: !!opt['chromium-sandbox'],
    write_guard: parseWriteGuard(opt['write-guard'] as string | undefined),
    default_allowed_origins: defaults,
    test_origins: opt['test-origin'] ?? [],
    commands,
    connectors: opt['connectors-config'] ? (JSON.parse(readFileSync(resolve(String(opt['connectors-config'])), 'utf8')) as ServerConfig['connectors']) : undefined,
    allow_cdp_connect: !!opt['allow-cdp-connect'],
    allow_sensitive_data: !!opt['allow-sensitive-data'],
    max_sessions: opt['max-sessions'] ? Number(opt['max-sessions']) : DEFAULT_SERVER_CONFIG.max_sessions,
    retention_hours: opt['retention-hours'] ? Number(opt['retention-hours']) : DEFAULT_SERVER_CONFIG.retention_hours,
  };
}

function fail(msg: string): never {
  process.stderr.write(`abr: ${msg}\n`);
  process.exit(2);
}

function client(): AbrClient {
  const url = opt.url ?? process.env.ABR_URL ?? 'http://127.0.0.1:8787';
  const token = opt.token ?? process.env.ABR_TOKEN ?? process.env.ABR_OPERATOR_TOKEN;
  if (!token) fail('no token: pass --token or set ABR_TOKEN (see <data-dir>/tokens.json)');
  return new AbrClient(url, token);
}

function out(v: unknown): void {
  process.stdout.write(JSON.stringify(v, null, 2) + '\n');
}

function onShutdown(service: BrowserService, extra?: () => void): void {
  let closing = false;
  const stop = async () => {
    if (closing) return;
    closing = true;
    extra?.();
    await service.shutdown().catch(() => undefined);
    process.exit(0);
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}

async function main(): Promise<void> {
  const cmd = positionals[0];
  if (!cmd || opt.help) {
    process.stdout.write(HELP);
    return;
  }
  switch (cmd) {
    case 'serve': {
      const cfg = serverConfig();
      const service = new BrowserService(cfg);
      const tokens = loadOrCreateTokens(cfg.data_dir);
      const host = opt.host ?? '127.0.0.1';
      const httpOpts: HttpOptions = {
        tls: opt['tls-cert'] || opt['tls-key'] ? { cert: readFileSync(resolve(String(opt['tls-cert'] ?? fail('--tls-cert is required with --tls-key')))), key: readFileSync(resolve(String(opt['tls-key'] ?? fail('--tls-key is required with --tls-cert')))) } : undefined,
        behindTlsProxy: !!opt['behind-tls-proxy'],
      };
      try {
        assertTransportSafe(host, httpOpts);
      } catch (e) {
        fail((e as Error).message);
      }
      if ((opt.profile ?? 'development') === 'production') {
        // Refuse to start unless every isolation requirement is verified, not assumed.
        const checks = [...staticChecks(cfg, { host, tls: !!httpOpts.tls, behind_tls_proxy: !!httpOpts.behindTlsProxy }), await verifyChromiumSandbox()];
        const failed = productionFailures(checks);
        if (failed.length) {
          await service.shutdown();
          fail(`--profile production: ${failed.length} required isolation check(s) did not pass:\n` + failed.map((c) => `  ${c.status} ${c.id}: ${c.evidence}${c.remedy ? `\n      fix: ${c.remedy}` : ''}`).join('\n'));
        }
        process.stderr.write(`production profile: ${checks.filter((c) => c.status === 'PASS').length}/${checks.length} isolation checks passed (all required ones)\n`);
      } else if (opt.profile !== undefined && opt.profile !== 'development') {
        fail('--profile must be "development" or "production"');
      }
      const server = createHttpServer(service, tokens, httpOpts);
      const port = await listen(server, Number(opt.port ?? 8787), host);
      const scheme = httpOpts.tls ? 'https' : 'http';
      // Never print tokens: only where they live.
      process.stderr.write(
        `ABR listening on ${scheme}://${host}:${port}${httpOpts.behindTlsProxy ? ' (behind a TLS proxy: only X-Forwarded-Proto: https requests are served)' : ''}\n  operator console: ${scheme}://${host}:${port}/console\n  tokens: ${cfg.data_dir}/tokens.json (or ABR_AGENT_TOKEN / ABR_OPERATOR_TOKEN)\n  max level: ${cfg.max_level}; default origins: ${cfg.default_allowed_origins.join(', ')}\n`,
      );
      onShutdown(service, () => server.close());
      return;
    }
    case 'mcp': {
      const cfg = serverConfig();
      const all = opt.tools === 'all';
      if (!all) {
        // The agent tools: free on this machine, a person's yes on real websites. An explicit --max-level still rules.
        process.env.ABR_LOG_LEVEL ??= 'warn';
        cfg.allow_loopback = true;
        // Holding every POST of a real website (searches, analytics) would ask the person at each click.
        if (opt['write-guard'] === undefined) cfg.write_guard = 'off';
        cfg.max_level = (opt['max-level'] as PermissionLevel | undefined) ?? 'external_side_effects';
        cfg.data_dir = resolve(opt['data-dir'] ?? process.env.ABR_DATA_DIR ?? join(tmpdir(), `abr-${userInfo().username}`));
      }
      const service = new BrowserService(cfg);
      // stdout carries the MCP protocol: everything human-readable goes to stderr.
      let close: (() => void) | undefined;
      if (opt['console-port']) {
        const tokens = loadOrCreateTokens(cfg.data_dir);
        const server = createHttpServer(service, tokens);
        const port = await listen(server, Number(opt['console-port']), '127.0.0.1');
        close = () => server.close();
        process.stderr.write(`ABR operator console: http://127.0.0.1:${port}/console (operator token in ${cfg.data_dir}/tokens.json)\n`);
      }
      if (!all) {
        const agent = new AgentBrowser(service.manager, { dir: resolve(opt.app ?? process.env.ABR_APP ?? '.'), start: opt.start, logs: opt.log?.map((f) => resolve(f)) });
        await createAgentMcpServer(agent).connect(new StdioServerTransport());
        const stop = async () => {
          await agent.close().catch(() => undefined);
          close?.();
          await service.shutdown().catch(() => undefined);
          process.exit(0);
        };
        for (const e of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) process.on(e, () => void stop());
        process.stdin.on('end', () => void stop());
        // The client is gone without a goodbye.
        process.stdout.on('error', () => void stop());
        return;
      }
      await runMcpStdio(service);
      onShutdown(service, close);
      process.stdin.on('end', () => void service.shutdown().then(() => process.exit(0)));
      return;
    }
    case 'testapp': {
      const { startTestApp } = await import('../../testapp/server.js');
      const app = await startTestApp(Number(opt.port ?? 4300), Number(opt['other-port'] ?? 4301));
      process.stderr.write(`test app: ${app.url}\ncross-origin helper: ${app.otherUrl}\n`);
      process.on('SIGINT', () => void app.close().then(() => process.exit(0)));
      return;
    }
    case 'doctor': {
      if (opt.isolation) {
        const cfg = serverConfig();
        const checks = [...staticChecks(cfg), await verifyChromiumSandbox()];
        const failed = productionFailures(checks);
        out({ isolation: checks, production_ready: failed.length === 0, failing_required: failed.map((c) => c.id) });
        if (failed.length) process.exitCode = 1;
        return;
      }
      const engines = await probeEngines();
      out({ node: process.version, platform: process.platform, engines });
      if (!Object.values(engines).some((e) => e.available)) process.exitCode = 1;
      return;
    }
    case 'tools':
      return out((await client().tools()).map((t) => ({ name: t.name, description: t.description })));
    case 'call': {
      const tool = positionals[1] ?? fail('usage: abr call <tool> [json|@file]');
      const raw = positionals[2] ?? '{}';
      const input = JSON.parse(raw.startsWith('@') ? readFileSync(raw.slice(1), 'utf8') : raw) as Record<string, unknown>;
      const r = await client().call(tool, input);
      out({ ...r, images: r.images?.map((i) => ({ artifact_id: i.artifact_id, mime: i.mime, bytes: Math.floor((i.base64.length * 3) / 4) })) });
      if (!['success', 'ok'].includes(String(r.data.status))) process.exitCode = 1;
      return;
    }
    case 'sessions':
      return out(await client().sessions());
    case 'approvals':
      return out(await client().approvals('pending'));
    case 'approve':
    case 'reject': {
      const id = positionals[1] ?? fail(`usage: abr ${cmd} <approval_id>`);
      return out(await client().decide(id, cmd === 'approve' ? 'approved' : 'rejected', opt.note));
    }
    case 'control': {
      const [, sid, op] = positionals;
      if (!sid || !['pause', 'resume', 'cancel'].includes(op ?? '')) fail('usage: abr control <session_id> pause|resume|cancel');
      return out(await client().control(sid, op as 'pause' | 'resume' | 'cancel'));
    }
    default:
      fail(`unknown command "${cmd}". Run abr --help.`);
  }
}

main().catch((e: Error) => {
  process.stderr.write(`abr: ${e.message}\n`);
  process.exit(1);
});

function parseWriteGuard(v: string | undefined): WriteGuardMode {
  if (v === undefined) return 'actions';
  if (v === 'actions' || v === 'strict' || v === 'off') return v;
  throw new Error(`--write-guard must be actions, strict or off (got "${v}")`);
}
