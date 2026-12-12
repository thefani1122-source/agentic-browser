# Agentic Browser Runtime (ABR)

A real Chromium that AI agents can see, operate and diagnose through a typed, policy-governed interface —
over **MCP**, **REST + SSE**, a **TypeScript SDK** or a **CLI**. ABR contains no model logic; any LLM or
agent framework can drive it.

- **Eyes**: compact page summaries, interactive-element inventories with stable refs, accessibility and
  DOM views, screenshots, frames and open shadow DOM, network, console/page errors, storage, performance.
- **Hands**: click/dblclick/hover/fill/type/press/select/check/upload/scroll/drag/dialogs/tabs/popups,
  semantic targets first, coordinate actions bound to a fresh screenshot, refusal to guess on ambiguity,
  stale-reference detection, postconditions (`expect`) so success means the outcome was observed.
- **Safety**: ephemeral isolated sessions, origin allow-list (incl. redirect hops and private networks),
  permission levels, human approval for external side effects, secret redaction, task-scoped files,
  budgets, pause/cancel, crash recovery.
- **Evidence**: immutable hashed artifacts, append-only timeline, assertions, acceptance criteria with
  PASS / FAIL / BLOCKED / NOT TESTED / INCONCLUSIVE, reports that say what was *not* verified.

Docs: [architecture](docs/architecture.md) · [tool reference](docs/tool-reference.md) ·
[security model](docs/security-model.md) · [test results & limitations](docs/test-results.md) ·
[ADR 0001](docs/adr/0001-implementation-plan.md)

## Setup

Requirements: Node 22+, Linux/macOS, and a Chromium for Playwright.

```bash
npm install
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

### MCP (Claude Desktop, Claude Code, or any MCP client)

```json
{
  "mcpServers": {
    "abr": {
      "command": "npx",
      "args": ["tsx", "/ABSOLUTE/PATH/agentic-browser/src/interfaces/cli.ts", "mcp",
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
what any agent may request. Agents have no tool to approve anything.

## Tests

```bash
npm run test:unit
```

```bash
npm run test:integration
```

Unit tests cover pure logic; integration tests run 28 scenarios against real Chromium and the test app —
no browser mocks. See [docs/test-results.md](docs/test-results.md) for the latest results.

## Layout

```
src/contracts   shared types and statuses        src/policy     origin, risk, levels, approvals, redaction
src/provider    Playwright provider              src/cdp        allow-listed CDP adapter
src/session     session lifecycle and manager    src/observation in-page library + observe modes
src/actions     target resolution + action engine src/evidence  artifacts, timeline, assertions, reports
src/integrations diagnostic connectors           src/service    tool registry (26 tools)
src/interfaces  MCP, REST/SSE, operator console, CLI          src/sdk  TypeScript client
testapp/        controlled test application      tests/         unit + real-browser integration
```
