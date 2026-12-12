# ADR 0001 — Repository-aware implementation plan and key decisions

Status: accepted · Date: 2026-12-11

## Repository inspection (before any code)

- `/home/user` was empty: no git repo, no code, no conventions to preserve.
- Toolchain present: Node 22.23, npm 10, TypeScript, Playwright 1.63.0 with a
  preinstalled **Chromium 158** (`PLAYWRIGHT_BROWSERS_PATH=/opt/pw-browsers`).
- **Firefox and WebKit are not installed** and the network policy does not allow
  downloading them. They are therefore reported as `unsupported` at runtime, not claimed.
- Network: npm registry reachable; most of the public web is not (egress proxy). All
  real-browser testing therefore targets a controlled local test application.

No conflicts with existing code. Conflicts with the specification are listed under
"Deviations".

## Decisions (answers to spec §19)

| # | Question | Decision |
|---|---|---|
| 1 | Local / remote | Local runtime first. Remote clients use the authenticated REST API (bound to 127.0.0.1 by default). `connect` to an existing browser over CDP exists behind an explicit server flag (`--allow-cdp-connect`), off by default. |
| 2 | Ephemeral / persistent | **Ephemeral only** in v0.1: one fresh browser process + context per session. Persistent profiles return `unsupported`. The user's personal Chrome profile is never read. |
| 3 | Browser versions | Chromium 158 (Playwright 1.63 build) on Linux x64. Firefox/WebKit: `BrowserProvider` path exists; returns `unsupported` until launch succeeds. |
| 4 | CDP domains | Allow-list in `src/cdp/allowlist.ts`: `Performance.enable/getMetrics`, `Log.enable`, `Page.setLifecycleEventsEnabled`, `Network.enable/emulateNetworkConditions`, `Emulation.setCPUThrottlingRate`, `Tracing.start/end`, `Runtime.enable` (internal), `Browser.getVersion`. No arbitrary CDP passthrough. |
| 5 | Network hosts | Per-session origin allow-list. Default when none given: public web only; private/loopback/link-local/metadata addresses denied. Local dev servers must be allow-listed explicitly. Cloud metadata endpoints are always denied. |
| 6 | Operations without approval | `observe` level: read-only tools. `interact`: navigation and input in allowed origins. `test_mutation`: plus form submits/mutations. High-risk actions (pay, buy, send, publish, delete, transfer, …) always need a fresh human approval bound to the exact action, at any level; below `external_side_effects` they are blocked. |
| 7 | Artifact retention | Session data kept until `retention_hours` (default 24h) after session end, swept at startup and hourly. Optional AES-256-GCM at rest with `ABR_ARTIFACT_KEY`. |
| 8 | Redaction | Headers (`authorization`, `cookie`, `set-cookie`, `proxy-authorization`, `x-api-key`, `x-auth-token`, …), JSON/form fields named like password/token/secret/api_key/session, bearer/JWT-looking strings, cookie values, password input values (also masked in screenshots). Optional email/phone redaction. |
| 9 | Acceptance criteria | Passed at session creation (`acceptance_criteria: string[]`), stored versioned with the session (ids `c1..cn`). Verdicts are recorded only through assertions (`browser_assert` with `criterion_id`) or explicit `browser_criterion` records that must cite evidence. |
| 10 | Diagnostic integrations | Connector interface + one real connector: an allow-listed **command/test-runner** connector (off unless configured). Logs/traces/metrics/DB connectors: interface only, reported as "not connected". |

## Deviations from the specification (justified)

1. **Single package instead of a monorepo.** Spec §14 suggests `apps/` + `packages/`.
   With no existing repo and one consumer, a single TypeScript package with the same
   module boundaries under `src/` (`contracts`, `policy`, `provider`, `cdp`, `session`,
   `observation`, `actions`, `evidence`, `service`, `interfaces/{mcp,http,cli}`, `sdk`,
   `integrations`) gives the same separation with one build. Splitting later is mechanical.
2. **Control plane and browser driver run in one Node process.** Browsers are still
   separate OS processes talking over Playwright's pipe transport (no TCP debugging port
   is opened). A separate worker process/container per session is not implemented.
3. **No LLM inside the runtime.** Spec §7.3 "semantic observe/act/extract" is delivered
   deterministically: `browser_find` ranks candidates for a natural-language description
   with lexical scoring; `browser_extract` returns tables/forms/lists/links. The calling
   model does the reasoning. This follows principle 1 (model-agnostic).
4. **Task-local scripting (§7.5) not implemented.** Instead `browser_batch` runs a list of
   ordinary tool calls through the same policy and event pipeline (stop on first failure).
5. **CPU/memory quotas** per browser are not enforced by cgroups; we enforce session
   duration, action budget, tab count, artifact bytes, download size and concurrent
   session limits, and one browser process per session so a session can be killed whole.

## Build order (vertical slices)

1. Contracts + policy (unit-testable without a browser).
2. Provider + session manager + navigation/screenshot (real Chromium).
3. Observation (inventory, refs, ARIA, text) + action engine (resolution, actionability,
   ambiguity, staleness, coordinates).
4. Diagnostics: network/console/exceptions (Playwright events), CDP adapter (logs,
   lifecycle, metrics, throttling, tracing), storage.
5. Evidence: artifact store, event timeline, assertions, criteria, reports.
6. Interfaces: tool registry → MCP (stdio), REST + SSE, CLI, TypeScript SDK, operator console.
7. Security hardening + crash recovery + cancellation; integration suite of the 20 scenarios.

## Findings during implementation (recorded after the real-browser suite ran)

1. **Playwright route handlers never see redirect hops.** A page on an allowed origin could bounce the
   browser to a private or disallowed host; the request was sent and only the post-navigation check
   blanked the page. Fixed by a runtime-internal CDP `Fetch` interceptor (Chromium) that pauses every
   request and fails redirect hops whose target the origin policy rejects, before they are sent. An
   earlier attempt (`route.fetch` with `maxRedirects: 0` + fulfill) was rejected: the browser follows a
   fulfilled 3xx without re-entering the route handler, so chained redirects still escaped. Covered by S1
   with server-side evidence (the disallowed server's request log stays empty).
2. **Session readiness window.** The context `page` event could register the first tab before
   `session_create` awaited it, so the session reported ready before the redirect guard was attached.
   Tab setup is now a promise that `session_create` and every action await.
3. **Error-page commit races.** After a blocked navigation Chromium commits `chrome-error://` asynchronously
   and interrupted the agent's next navigation, cascading. `navigate` now waits (bounded) for that commit,
   and "interrupted by another navigation" is reported as success only when the document chain
   evidence shows the requested page loaded.
4. **Crash recovery over-reported.** After a browser crash Playwright closes every page, so recovery found
   no URLs yet returned `success`; failed reloads were also listed as reopened. Recovery now distinguishes
   agent-closed tabs, reopens all tabs, and returns `partially_completed` with `failed` entries.
5. **Policy errors inside the action pipeline** (e.g. upload path traversal) surfaced as `failed`; they now
   keep `blocked_by_policy`. Postcondition polling stops as soon as a session is cancelled.
6. Redaction key matching was substring-based (`shipping` matched `pin`, `author` matched `auth`); it is now
   token-aware for short words.
