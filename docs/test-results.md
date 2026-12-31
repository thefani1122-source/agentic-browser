# Test results and known limitations

## Agent tools (0.2.0, 2026-12-31)

Unit 24/24, integration 41/41 (13 of them new: `tests/integration/agent.test.ts`, one bug per button).

**Can a model find the bugs with it?** The same small model, the same prompt ("try every button, say what is broken
and why"), a shop page with 8 bugs behind its buttons. Three runs each, **without access to the code**:

| | ABR | Playwright MCP 0.0.88 |
|---|---|---|
| Runs that found the error inside a `200` ("Settings saved", but permission denied) | 3 of 3 | 0 of 3 (all: "works") |
| Runs that found why "Load products" shows nothing | 3 of 3 | 0 of 3 |
| The other 6 bugs | 3 of 3 | 3 of 3 noticed; cause of the refund crash 0 of 3 |
| Input tokens, all turns | 313,000–331,000 | 493,000–1,235,000 |
| Turns | 26–28 | 39–66 |
| Cost per run | $0.007–0.011 | $0.016–0.027 |

**With access to the code** (two runs each on that page, and on a React + Express app): both found every bug. ABR took
23–25 turns on the page against 39–46, about half the cost. On the React app one ABR run had no browser at all: a dev server left
over from the runs before held the port, and `open` did not say so. It does now.

How far this carries: the page was written together with the tool, so its bugs are of the kinds the tool looks for;
the apps are small; the runs are few. It has not been measured whether an agent *builds* better software with it.

| Characters | ABR 0.1 (26 tools) | ABR 0.2 | Playwright MCP |
|---|---|---|---|
| Tool definitions | 50,176 | 4,352 | 21,857 |
| First view of the page | 6,259 | 586 | 906 |
| Reply to one click | 877–1,448 | 81–762 | 489–632 |

A click on a page with an open event stream took 1.24 s in 0.1 and takes 0.25–0.4 s now. A 4 s request, "pending" in 0.1, is
waited for (up to 10 s).

Tried by hand on Vite + React + Express, Next.js 16 and Flask: caller, handler and crash line were right in all three.

**Known limits**

- Source lines need source maps (dev servers have them) and the project directory.
- Handlers are found by the path in the code or in the file name. A path put together at run time is not found.
- A page that only claims something ("Message sent", and no request) is reported as "no request was sent", not as a problem.
- A wrong total, a wrong price, a bad layout: nothing here knows what is right. Use `check`, or a screenshot.
- "Has no click handler" is only said for the main page, not inside frames. Cross-origin frames were not tried with the six tools.

## The 26 tools

## Environment of the recorded run

- Linux container, Node v22.23.5, Playwright 1.63.0, **Chromium 158.0.8127.88 (headless)**
- Firefox and WebKit binaries are **not installed** here (`abr doctor` reports them unavailable)
- No outbound internet beyond package registries: every browser test runs against the local test app

## Commands

```bash
npm run typecheck
```

```bash
npm test
```

`npm test` runs `test:unit` then `test:integration` (`--test-concurrency=1 --test-timeout=120000`).
Integration tests launch real Chromium per session and assert on page state, network records, files on
disk and the test app's server-side state. No browser behaviour is mocked.

## Latest result

```
unit:         # tests 12  # pass 12  # fail 0   (0.1 s)
integration:  # tests 28  # pass 28  # fail 0   (68.2 s)
```

Re-run on 2026-12-12 in a fresh container, immediately before the first commit: unit 12/12,
integration 28/28 (73.7 s), exit code 0.

Two earlier full runs during development (before `tools.test.ts` was added: 33/33 total, then 23/23
integration) also passed. No flaky failures were seen, but three runs cannot prove there are none.

| # | Scenario (spec acceptance suite) | File | Result |
|---|---|---|---|
| S1 | Navigation and tabs, allow-list, single + chained redirect blocking with server-side evidence | core | PASS |
| S2 | Element discovery: refs, hidden/disabled/covered, open shadow DOM, iframe refs | core | PASS |
| S3 | Semantic interactions incl. shadow DOM, iframe, dialogs (confirm/prompt), select/check, keys | core | PASS |
| S4 | Form submission: wrong password → `failed`/POSTCONDITION_NOT_MET with the 401 correlated; registration validation; mutation blocked at `interact` | core | PASS |
| S5 | Disabled, hidden, covered (ELEMENT_OBSCURED, force needs reason), moving targets | core | PASS |
| S6 | Stale refs after DOM replacement, unknown refs, ambiguous targets with candidates | core | PASS |
| S7 | SPA routing (no document load), backend item created, refs stale after re-render, history | core | PASS |
| S8 | Network inspection; bearer token and secret response fields redacted in outputs **and on disk** | diagnostics | PASS |
| S9 | Failed API diagnosis: UI error ↔ 500 correlated; `no_failed_requests` gives FAIL with evidence | diagnostics | PASS |
| S10 | Console errors and uncaught exceptions attributed to the action | diagnostics | PASS |
| S11 | Screenshots are real PNGs with matching SHA-256; password mask verified by pixel sampling in an independent browser; canvas click via coordinates; stale screenshot refused | diagnostics | PASS |
| S12 | Mobile device emulation, responsive menu, overflow check, network/CPU throttling | diagnostics | PASS |
| S13 | Popup with opener messaging; same-origin frame; disallowed cross-origin frame blocked and reported; allowed cross-origin frame present | diagnostics | PASS |
| S14 | Link and blob downloads stored as artifacts; staged upload; path traversal and absolute paths refused | diagnostics | PASS |
| S15 | Session isolation: cookies, storage, refs, artifacts, contexts, directories | safety | PASS |
| S16 | Levels, server ceiling, action budget, approval lifecycle (pending, bound, single use, reject); backend purchase count exactly 1 | safety | PASS |
| S17 | Prompt-injection text shown as untrusted data; policy unchanged; obeying it is blocked | safety | PASS |
| S18 | Real tab crash and real browser crash (CDP test hooks), detection and recovery; evidence kept | safety | PASS |
| S19 | Pause/resume; cancel during an action → not success, browser released, session unusable | safety | PASS |
| S20 | Report: overall FAIL, per-criterion PASS/FAIL/NOT TESTED with evidence, PASS-without-evidence refused, database limitation stated | safety | PASS |
| — | MCP: separate `abr mcp` process via the MCP SDK client over stdio; image content; isError only for invalid input | interfaces | PASS |
| — | REST + SSE via SDK: auth, artifact bytes/hash, approvals operator-only (403 for agents), pause/resume, event stream; CLI | interfaces | PASS |
| — | **Self-inspection**: an ABR session drives ABR's operator console in Chromium, verifies the pending approval renders, is itself stopped from self-approving (`needs_approval`), then after a human approves that click approves the worker's purchase through the UI; operator token absent from its timeline and network records | interfaces | PASS |
| — | `browser_wait`, `browser_batch`, `browser_trace` (CDP metrics, performance trace, Playwright trace), `browser_diagnostics` (command connector PASS/FAIL, unregistered commands refused, level gate), tab limit, timezone/locale | tools | PASS |

## Bugs the real-browser suite found (all fixed, regression-tested)

1. Redirect hops bypassed the origin policy (Playwright never routes them) — security bug. Now a CDP
   Fetch interceptor checks each hop before it is sent (S1).
2. Sessions reported ready before the redirect guard was attached.
3. A blocked navigation's error-page commit interrupted the agent's next navigations in a cascade.
4. Crash recovery returned `success` while reopening nothing; failed reloads were listed as reopened (S18).
5. Upload path traversal returned `failed` instead of `blocked_by_policy` (S14).
6. Opening a tab beyond the limit reported `success` while the tab was silently closed.
7. `browser_wait for:"request"` missed requests already in flight when the wait began.
8. `browser_diagnostics run` returned the connector verdict (`PASS`) in the `status` field, outside the
   status enum; now `status` + `verdict`.
9. `text` postconditions ignored iframes, so outcomes rendered inside a frame read as FAIL.
10. Cancelled actions kept polling postconditions for their full timeout.
11. Redaction over-matched keys (`shipping`, `author`).

## NOT TESTED / not implemented (honest list)

| Area | Status |
|---|---|
| Firefox, WebKit | NOT TESTED — binaries not installed; the provider launches them via Playwright but CDP features (redirect guard, metrics, throttling, crash hooks) are Chromium-only |
| Attaching to an existing browser (`connect_endpoint`, `--allow-cdp-connect`) | Implemented, NOT TESTED |
| Headed mode (`--headed`) | NOT TESTED (no display here) |
| Real public websites | NOT TESTED — no internet in this environment; behaviour on heavy production sites, bot protection, CAPTCHAs unknown |
| `drag`, `dblclick`, `geolocation`, `offline`, `reduced_motion` emulation | Implemented, NOT TESTED |
| WebSocket policy (`routeWebSocket`) | Implemented, NOT TESTED |
| Session expiry, retention sweep, artifact quota through the full stack | Quota unit-tested; expiry and sweep NOT TESTED |
| Live view image (`/live.png`) and console Pause/Resume/Cancel buttons | Endpoints exercised via REST; console buttons NOT clicked in a test |
| Redirect hops inside cross-origin iframes and workers; first navigation of a popup | Known gap (see security model) |
| Closed shadow roots, canvas/WebGL contents, PDF viewer | Unsupported: not observable via DOM; coordinate actions are the fallback |
| Server logs, tracing, metrics, database, deployment connectors | Not implemented; reported as `connected: false`, so reports cap assurance at browser behaviour |
| Concurrency at scale (many sessions), long-running sessions, memory growth | NOT TESTED; default limit is 8 concurrent sessions |
| Windows / macOS | NOT TESTED |
