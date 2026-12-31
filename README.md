# Agentic Browser Runtime (ABR)

A real Chromium for coding agents: it starts the app you are building, uses it, and says **what each click
caused**. Not only "clicked", but what changed on the page, which request was sent, what the backend answered,
what is wrong with it, and the source line on both sides.

```
> act: click "Create order"
click Create order: 3 problems
PROBLEM POST /api/orders → 500. Backend says: Error TypeError: Cannot read properties of undefined (reading 'name')
  sent {"customerName":"Sana"}
  from src/api.ts:4  const res = await fetch(BASE + path, {
     src/App.tsx:19  await request('POST', '/orders', { customerName: name });
  handled at server/index.js:6  app.use('/api/orders', orders);
  backend failed at server/orders.js:7  const label = customer.name.trim();
PROBLEM The page's script crashed: SyntaxError: Unexpected token '<', "<!DOCTYPE "... is not valid JSON
PROBLEM The page shows the user nothing about that failure
```

It also reports the failures that look like success: an error inside a `200`, a list the backend returned under
another name than the page reads, a button without a handler, one click that sends the same request twice.

## Install in Claude Code

```bash
claude plugin marketplace add thefani1122-source/agentic-browser
```

```bash
claude plugin install abr@abr
```

Needs Node 22. On first use it puts Playwright in `~/.abr`, and downloads Chromium unless Chrome is installed.
Then ask: "open the app and try the checkout".

Any other MCP client (Codex, Cursor, …), from a clone:

```json
{ "mcpServers": { "abr": { "command": "node", "args": ["/ABSOLUTE/PATH/agentic-browser/plugin/dist/abr.mjs", "mcp", "--app", "/PATH/TO/YOUR/APP"] } } }
```

## The six tools

| Tool | What it does |
|---|---|
| `open` | Opens a url; without one, starts the project's `dev`, `start` or `serve` script and opens that. `device: "iPhone 13"` for a phone |
| `act` | One or more steps: click, fill, select, press, upload, drag, back… Controls are named as you see them: `"Add order"`. Stops at the first problem |
| `look` | The page as text with refs, or a screenshot |
| `inspect` | One request in full, network, console, server log, WebSocket messages, storage, performance, one control, or a JavaScript expression |
| `check` | Waits until a text, address or request is there, or nothing has failed |
| `close` | Closes the browser and stops the app |

`PROBLEM` is a fact. `CHECK` is worth a look and may be fine. Details: [agent tools](docs/agent-tools.md).

On your own machine nothing is blocked or needs approval. On a real website, a control that looks like paying,
sending or deleting asks you first.

Options of `abr mcp`: `--app DIR`, `--start "CMD"` (repeat it for a separate backend), `--log FILE` for a server you
run yourself, `--headed` to watch.

## The detailed runtime

Under the six tools is a runtime with 26 typed tools (JSON), for products that need an audit trail:
`abr mcp --tools=all`, **REST + SSE**, a **TypeScript SDK** or a **CLI**. It contains no model logic.

- **Safety**, enforced by the runtime: network policy fixed by the server and enforced by a per-session egress proxy
  that checks every DNS answer; a write guard; action-bound human approvals; secret redaction; encrypted artifacts;
  commands with an empty environment; a production profile that verifies the Chromium sandbox before it starts.
- **Backend evidence**: read-only connectors for logs, databases, traces, metrics and deployment health.
- **Evidence**: immutable hashed artifacts, append-only timeline, assertions, acceptance criteria with
  PASS / FAIL / BLOCKED / NOT TESTED / INCONCLUSIVE, reports that say what was *not* verified.

Docs: [agent tools](docs/agent-tools.md) · [architecture](docs/architecture.md) · [tool reference](docs/tool-reference.md) ·
[security model](docs/security-model.md) · [deployment guide](docs/deployment.md) ·
[connectors](docs/connectors.md) · [capability matrix](docs/capability-matrix.md) ·
[test results & limitations](docs/test-results.md) · ADRs:
[0001](docs/adr/0001-implementation-plan.md) [0002 network](docs/adr/0002-network-boundary.md)
[0003 side effects](docs/adr/0003-side-effect-control.md)
[0004 production profile](docs/adr/0004-production-profile.md)
[0005 connectors](docs/adr/0005-observability-connectors.md)

**Status**: verified on Linux + Chromium only. Firefox and WebKit are not tested. See
[known limitations](docs/test-results.md#not-tested--known-limitations) before deploying.

## Setup

Requirements: Node 22+, Linux (macOS untested), and a Chromium for Playwright.

```bash
npm ci
```

```bash
npx playwright install chromium
```

(Skip the second step if `PLAYWRIGHT_BROWSERS_PATH` already holds a matching Chromium.) Check with:

```bash
npm run abr -- doctor
```

Build a standalone `abr` binary (optional): `npm run build`, then `node dist/src/interfaces/cli.js …`.

## Try it

Start the controlled test application (login, forms, SPA, failing API, popups, frames, downloads, canvas…):

```bash
npm run testapp
```

### MCP with all 26 tools

```json
{
  "mcpServers": {
    "abr": {
      "command": "npx",
      "args": ["tsx", "/ABSOLUTE/PATH/agentic-browser/src/interfaces/cli.ts", "mcp", "--tools=all",
               "--allowed-origin", "http://127.0.0.1:4300", "--console-port", "8788"]
    }
  }
}
```

The agent gets 26 `browser_*` tools (see the [reference](docs/tool-reference.md)). With `--console-port`,
a human approves high-impact actions at `http://127.0.0.1:8788/console` using the operator token from
`.abr-data/tokens.json`.

### REST + SSE

```bash
npm run abr -- serve --port 8787 --allowed-origin http://127.0.0.1:4300
```

```bash
export ABR_TOKEN=$(node -e "console.log(require('./.abr-data/tokens.json').agent)")
curl -s -X POST http://127.0.0.1:8787/v1/tools/browser_session_create -H "authorization: Bearer $ABR_TOKEN" -H 'content-type: application/json' -d '{"start_url":"http://127.0.0.1:4300/login"}'
```

Endpoints: `GET /v1/tools`, `POST /v1/tools/:name`, `GET /v1/sessions`, `GET /v1/sessions/:id/stream` (SSE),
`GET /v1/sessions/:id/artifacts/:artifact_id`; operator token only: `GET /v1/approvals`,
`POST /v1/approvals/:id`, `POST /v1/sessions/:id/control`, `GET /v1/sessions/:id/live.png`; `GET /console`.

### TypeScript SDK

```ts
import { AbrClient } from 'agentic-browser-runtime';

const abr = new AbrClient('http://127.0.0.1:8787', process.env.ABR_TOKEN!);
const { data } = await abr.createSession({ start_url: 'http://127.0.0.1:4300/login', acceptance_criteria: ['Login works'] });
const sid = data.session_id;
await abr.act(sid, 'fill', { label: 'Email' }, { value: 'test@example.com' });
await abr.act(sid, 'fill', { label: 'Password' }, { value: 'correct-horse-battery' });
const r = await abr.act(sid, 'click', { role: 'button', name: 'Sign in' }, { expect: [{ type: 'text', text: 'Signed in as' }] });
console.log(r.data.status, r.data.events?.requests);
const stop = abr.events(sid, (e) => console.log(e.seq, e.type));
console.log((await abr.report(sid, 'markdown')).data.markdown);
stop.abort();
```

### CLI

```bash
npm run abr -- call browser_observe '{"session_id":"sess_…","mode":"summary"}'
```

`abr approvals`, `abr approve <id>`, `abr reject <id>` and `abr control <session> pause|resume|cancel`
need the operator token (`--token` or `ABR_TOKEN`).

## Permission model in one paragraph

Sessions start at `interact` (no data changes). `test_mutation` allows saves/creates/sign-ups;
delete-like actions count as mutations only when every allowed origin is a declared test origin
(`--test-origin`, or localhost with `side_effect_policy: "test-data-only"`). `external_side_effects`
(pay, buy, send, publish, delete account, transfer…) additionally requires a human approval per action,
bound to that exact action and usable once. The server's `--max-level` (default `test_mutation`) caps
what any agent may request. Agents have no tool to approve anything. Labels are not trusted: the write
guard holds any non-GET request an action triggers toward a non-test origin unless the level allows it.

Network access is the operator's decision. Agents may narrow the allowed origins but never widen them or
reach private, loopback or metadata addresses that the operator has not granted (`--private-origin`).

## Tests

```bash
npm run test:unit
```

```bash
npm run test:integration
```

```bash
npm run test:security
```

```bash
scripts/security-checks.sh
```

`npm test` runs all three suites. Integration and security tests drive real Chromium against two test apps
(no browser mocks); security tests pass only when the prohibited destination's own server saw zero
requests. CI (`.github/workflows/ci.yml`) runs the same on every push. Performance numbers come from
`node --import tsx scripts/bench.ts`. See [docs/test-results.md](docs/test-results.md).

## Layout

```
src/agent       the six tools: page text and diff, findings, replies
src/app         runs the app, server log, source lines, route lookup
src/contracts   shared types and statuses        src/policy     origin, risk, levels, approvals, redaction
src/provider    Playwright provider              src/cdp        allow-listed CDP adapter
src/session     session lifecycle and manager    src/observation in-page library + observe modes
src/actions     target resolution + action engine src/evidence  artifacts, timeline, assertions, reports
src/integrations commands + observability connectors src/service  tool registry (26 tools)
src/network     per-session egress proxy         src/isolation  isolation probe / production profile
src/interfaces  MCP, REST/SSE, operator console, CLI          src/sdk  TypeScript client
plugin/         Claude Code plugin (bundled: npm run bundle)
testapp/        controlled test application      tests/         unit, integration, security (real browser)
deploy/         systemd unit, Dockerfile, compose, Caddyfile  scripts/ bench, security checks
```
