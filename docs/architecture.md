# Architecture

ABR is a model-agnostic browser runtime: a real Chromium driven through Playwright, with an observation
pipeline ("eyes"), an action engine ("hands"), CDP diagnostics behind an allow-listed adapter, a policy
layer, and an evidence system. There is no LLM inside it; agents connect over MCP, REST, the TypeScript SDK
or the CLI. Everything runs in one Node process (see ADR 0001 for why).

```
 agent (any LLM)                     human operator
   │ MCP stdio / REST / SDK / CLI        │ operator console (browser) / REST with operator token
   ▼                                     ▼
 interfaces/  mcp.ts  http.ts (REST+SSE, two tokens)  cli.ts  sdk/client.ts
   │
 service/service.ts  ── tool registry: 26 tools, zod-validated, errors → structured statuses
   │
 session/manager.ts  ── session limits, permission ceiling, test-origin rules, retention sweep
 session/session.ts  ── one ephemeral browser + context per session, tabs, network/console records,
   │                    exclusive() action lock, crash/recover, close/cancel
   ├─ observation/   inpage.ts (in-page JS library, refs registry) · observe.ts (modes)
   ├─ actions/       target.ts (resolution, ambiguity, stale refs, coordinates) · engine.ts (pipeline)
   ├─ policy/        network.ts (server ∩ grant ∩ request, DNS) · ip.ts · origin.ts · risk.ts
   │                 policy.ts · approvals.ts (operator-only) · redact.ts
   ├─ network/       egress-proxy.ts (per-session authenticated proxy; dials validated IPs only)
   ├─ cdp/adapter.ts allow-listed CDP: logs, lifecycle, metrics, throttling, emulation, redirect guard
   ├─ evidence/      artifacts.ts (immutable, hashed, optional AES-GCM) · timeline.ts (JSONL, seq)
   │                 keys.ts (key file, per-session HKDF keys) · assert.ts (checks → evidence) · report.ts (verdicts, assurance levels)
   ├─ integrations/  command-runner.ts (empty env, process groups, prlimit, run_as)
   │                 observability.ts (logs, read-only DB, tracing, metrics, deployment health)
   ├─ isolation/     probe.ts (doctor --isolation, serve --profile production)
   └─ provider/      Playwright provider (Chromium; Firefox/WebKit probed and reported)
```

## Request lifecycle of one action (`browser_act`)

1. **Lock and readiness.** `session.exclusive()` serialises state-changing calls so every network request,
   console message, dialog, popup and download is attributed to exactly one `action_id`. It first awaits
   tab setup (listeners + CDP guard) and any in-flight policy correction navigation.
2. **Usability.** Session must be `active` (paused → `blocked_by_policy`; crashed → `BROWSER_DISCONNECTED`),
   within its duration and action budget. The current page origin is re-checked.
3. **Resolve the target.** One strategy per target. Refs are looked up in a per-document registry kept in a
   non-enumerable window property (the DOM is never mutated). A ref is stale if its node is gone or its
   role/name fingerprint changed. Several visible matches → `ambiguous_target` with registered candidates;
   coordinates require a viewport `screenshot_id` whose layout signature still matches.
4. **Facts and risk.** Element facts (role, name, type, form submit labels, href) feed `classifyRisk`:
   `interaction`, `mutation` (save/create/sign up…), `external` (pay/buy/send/delete account…). The session
   level must allow the risk; `external` additionally needs a human approval bound to this exact action.
5. **Preconditions and execution** through Playwright with actionability checks on. `force` needs a reason.
6. **Settle** (network quiet, bounded) and **postconditions** (`expect`): the same checks as
   `browser_assert`. Not met → `failed` / `POSTCONDITION_NOT_MET`, never a generic success.
7. **Result**: status, resolved target, correlated events, `retry_safe`, warnings, evidence refs.

## The six agent tools (`src/agent`, `src/app`)

They sit on the same session and action engine, and replace its JSON with one story per action:

1. `outline.ts` takes the visible page as lines before and after, and compares them by ref, then by text.
2. The engine acts. `Session.settleAction` waits for the requests *this action* started, not for polling or streams.
3. `findings.ts` (pure functions) judges the evidence: refused, error inside a 200, sent twice, nothing happened, data not shown.
4. `source.ts` follows the request's call stack through source maps to the project; `routes.ts` finds the handler;
   `runner.ts` supplies what the server printed during the action.
5. `story.ts` writes it down, problems first.

## Observation modes

`summary` (page state, top elements, short text), `interactive` (paged inventory with refs, geometry,
obscured-by), `visual` (viewport screenshot + element boxes), `dom` (outline + HTML artifact),
`diagnostic` (failed requests, console/page errors, lifecycle, vitals), `full`. Large payloads become
artifacts referenced by id. All page-derived text is labelled untrusted.

## Network policy enforcement

The effective policy is fixed at session creation: server maximum ∩ operator task grant ∩ agent request
(`src/policy/network.ts`). Agents can only narrow it. It is then enforced in layers (ADR 0002):

1. **Egress proxy** (the boundary). Chromium's context uses a per-session, authenticated proxy with no
   bypass list. The proxy resolves names itself, checks every DNS answer (failures deny), and dials the
   validated IP, so DNS rebinding cannot swap the address. Chromium flags stop it resolving names itself,
   force WebRTC through the proxy and disable QUIC.
2. `context.route('**/*')` and `routeWebSocket` check requests early, attach the write guard and add
   `traceparent` for operator-listed origins.
3. A CDP `Fetch` interceptor (Chromium) checks **redirect hops**, which Playwright's route handler never
   sees.
4. An init script blocks service-worker registration at the prototype level.
5. A post-navigation check sends the tab to `about:blank` if a disallowed main-frame URL ever commits.

Layers 2–5 are defence in depth: the security suite repeats every attack with them disabled.

## Side-effect control

`classifyRisk` judges labels and context; the **write guard** judges behaviour: during an action, any
non-GET request to a non-test origin is held unless the level allows it, and at `external_side_effects`
it needs an approval that only the operator channel can grant (ADR 0003).

## Evidence model

Timeline events carry a monotonic `seq`, optional `tab_id` and `action_id`, and are appended to
`events.jsonl`. Artifacts (screenshots, DOM, ARIA snapshots, downloads, traces, reports) are written once
(`wx`, mode 0400), hashed with SHA-256 and re-verified on read; with a key file they are AES-256-GCM encrypted under a
per-session HKDF key, with session and artifact id bound as AAD. Assertions produce evidence items; a
criterion can only be PASS with passing evidence. Reports state verdicts per criterion, the assurance
level reached (`browser_behavior` unless a connector added backend evidence with `source: 'integration'`),
and what was not verified.

## What is deliberately not here

No model logic, no vector DB, no message broker, no orchestration framework, no persistent or imported
browser profiles.
