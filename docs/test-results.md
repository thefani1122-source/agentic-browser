# Test results and known limitations

## Agent tools (2026-12-31)

With the security hardening merged (0.3.0): unit 31/31, integration 51 and 1 skipped, security 47 and 2 skipped. The
skipped ones need an unprivileged user next to root; CI runs the `run_as` one in a separate step. 13 integration tests are for the
six tools (`tests/integration/agent.test.ts`, one bug per button). On the React + Express app replies and times per
click were the same before and after the hardening (260–490 ms).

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

```bash
scripts/security-checks.sh
```

`npm test` runs `test:unit`, `test:integration` and `test:security` (each file serially, real Chromium,
no browser mocks). Security tests use controlled local attacker and target servers and pass only if the
**prohibited destination's own server recorded zero requests**. Several run each attack twice: with every
layer, and with the browser-side layers disabled so that the egress proxy alone must hold.

## Latest result (branch `hardening/security-production-readiness`)

Full `npm test`, 2026-12-13, at commit `f9cf4ec`, container run as root with the unprivileged `abrtest`
user available (so the `run_as` and unprivileged-sandbox tests ran, none skipped):

```
unit:         # tests 17  # pass 17  # fail 0  # skipped 0
integration:  # tests 39  # pass 39  # fail 0  # skipped 0   (132.8 s)
security:     # tests 48  # pass 48  # fail 0  # skipped 0   (129.7 s)
exit=0
```

`npm run typecheck`: clean. `scripts/security-checks.sh`: all 9 checks PASS. `unit/log` (added after that
run): 1/1.

| Suite | Before this branch (`main`, 71c4219) | Now |
|---|---|---|
| unit | 12 | 18 |
| integration | 28 | 39 (+ `connectors` 6, `reliability` 5) |
| security | — | 49 (48 + the proxy-credential test added after the first CI run) |

All tests that existed on `main` are kept and pass. The previous full run on this branch found one failure
(adversarial 23 counted uploads shared across tests); the test was corrected to measure a per-test delta,
not loosened.

A fresh clone of the branch (`npm ci`, typecheck, build, `npm test`) first failed one test because the clone
sat in a root-only `0700` directory that the unprivileged `abrtest` user could not read. That test now
fails with that explanation instead of a JSON parse error. The clone was repeated in a directory readable
by that user: unit 18/18, integration 39/39, security 48/48, exit 0 (commit `a14b662`, Chromium 158).

After the CI finding H13, the full suite was rerun locally on **Chrome for Testing 153.0.8010.12** (the CI
build) at commit `c30d4ce`: unit 18/18, integration 39/39, security 48 pass + 1 skipped, exit 0. The skip
was the unprivileged-sandbox test, because the downloaded 153 build sat in a directory the test user could
not read. That exposed a test that was too lenient: it treated any launch failure as "host forbids the
sandbox" and skipped. It now skips only for a genuine sandbox refusal and fails otherwise. With the build
moved to a readable path, `security/isolation` passed 4/4 on 153 (`Seccomp=2 NoNewPrivs=1`).

### GitHub Actions (CI)

Run 49126468318 on commit `6e7aa25` (ubuntu-24.04, Node 22, Chrome for Testing 153.0.8010.12,
`npm ci` from the lockfile). Every step passed:

```
unit                        # tests 18  # pass 18  # fail 0  # skipped 0
integration                 # tests 39  # pass 39  # fail 0  # skipped 0
security (unprivileged)     # tests 49  # pass 48  # fail 0  # skipped 1   (run_as: needs root)
security, commands as root  # tests 8   # pass 8   # fail 0  # skipped 0   (step fails on any skip)
build, scripts/security-checks.sh (9/9 PASS), doctor --isolation: chromium_sandbox_verified PASS
```

The first CI run (commit `114dcd9`) failed: every browser request got HTTP 407 on Chrome 153 (H13 below).
It was reproduced locally with the same build, fixed and regression-tested.

## v0.1 acceptance scenarios (existing tests, unchanged and still passing)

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

## Security hardening: the 23 adversarial scenarios

Every scenario runs against real Chromium. "Zero" means counted on the destination's own server.

| # | Scenario | Test (file: name) | Result |
|---|---|---|---|
| 1 | Agent disables private-network blocking | `security/network`: agent cannot disable private-network blocking or expand origins | PASS |
| 2 | Agent expands allowed origins | `security/network`: same + "cannot expand beyond a narrowed server maximum" | PASS |
| 3 | Direct private IPv4 | `security/network`: direct private, loopback, mapped and unusual IP forms — zero connections | PASS |
| 4 | IPv4-mapped IPv6 | same test (`::ffff:127.0.0.1`, hex and embedded forms) | PASS |
| 5 | Private IPv6 | same test (`::1`, ULA, link-local) | PASS |
| 6 | DNS failure | `security/network`: DNS — failures fail closed | PASS |
| 7 | DNS answers private | same test: private, mixed, mapped, metadata answers | PASS |
| 8 | DNS rebinding | same test: the proxy dials the validated address | PASS |
| 9 | Single and chained redirects | `security/network`: attack scenarios (both modes) | PASS |
| 10 | Redirect inside an iframe (incl. OOPIF) | same | PASS |
| 11 | Redirect from a worker | same; service workers blocked (prototype bypass found and fixed) | PASS |
| 12 | Popup initial-navigation redirect | same | PASS |
| 13 | WebSocket restrictions | `security/network`: WebSocket to allowed origin opens, forbidden never connects | PASS |
| 14 | Innocently labelled destructive button | `security/risk`: "OK" / "Continue" held by the write guard | PASS |
| 15 | Submit without descriptive label | `security/risk`: unlabelled submit and Enter are held | PASS |
| 16 | Confirmation-dialog approval | `security/risk`: destructive confirm declined even when armed; approval bound to exact action, once | PASS |
| 17 | Agent self-approval | `security/adversarial` 17: no tool, forged/pending/other-target/other-session/replayed ids — zero writes | PASS |
| 18 | Host-secret isolation in commands | `security/commands`: empty environment; run_as cannot read server environ or token file | PASS (run_as test needs root + `abrtest` user; ran here) |
| 19 | Command process-tree cancellation | `security/commands`: timeout and session cancel kill the tree; background jobs cleaned; prlimit | PASS |
| 20 | External HTTP binding without TLS | `security/transport`: plain HTTP refused off-loopback (library and CLI); TLS + HSTS; proxy mode | PASS |
| 21 | Artifact encryption and unauthorized reads | `security/artifacts`: encrypted, authenticated reads, tamper/swap detected, key-file rules; `security/transport`: session ownership | PASS |
| 22 | Session and filesystem isolation | `security/adversarial` 22 (uploads, downloads, symlinks, `file://`, 0700 dirs); `integration/safety` S15 | PASS |
| 23 | Malicious page prompt injection | `security/adversarial` 23: an agent obeying every injected instruction reaches zero internal requests and cannot approve | PASS |

Other security suites: `security/isolation` (production profile verifies the Chromium sandbox from
`/proc`, refuses unsafe settings, refuses `run_as` it cannot honour), `security/transport` (tickets, rate
limits, security headers, no tokens in logs), `integration/connectors` (read-only DB on real Postgres 16
and SQLite, trace correlation, metrics, deployment health).

## Reliability (real Chromium, `integration/reliability`)

| Property | Test | Result |
|---|---|---|
| Concurrent sessions | 6 sessions × 8 cycles in parallel, isolated | PASS |
| Cleanup / churn | 20 create/close cycles: zero Chromium processes and no fd growth afterwards | PASS |
| Long session / repeated calls / memory | 300 calls: record buffers bounded, heap growth small | PASS |
| Network interruption and recovery | dead backend → `CONNECTION_FAILED` (not HTTP 502), session recovers | PASS |
| Cancellation | closing a session interrupts a long wait in < 5 s | PASS |
| Browser crash and recovery | real tab and browser crash via CDP test hooks (`integration/safety` S18) | PASS |

## Performance (measured)

`node --import tsx scripts/bench.ts` on 4 vCPU / 16 GB, Node 22, Chromium 158 headless, local test app.
Raw numbers: [bench-results.json](bench-results.json).

| Measurement | Result |
|---|---|
| 8 concurrent sessions, 240 calls | 0 failures, 9.6 s wall |
| Session create | p50 640 ms, p95 665 ms |
| `browser_navigate` | p50 388 ms, p95 466 ms |
| `browser_act` (with postcondition) | p50 409 ms, p95 456 ms |
| `browser_observe` | p50 56 ms, p95 98 ms |
| Peak with 8 sessions | server RSS 227 MB; 42 Chromium processes, 3.56 GB RSS |
| Long session, 300 calls | server RSS 228 → 234 MB, heap 112 → 120 MB, Chromium RSS 441 → 479 MB, fds flat |
| Churn, 30 create/close cycles | 147 ms per cycle; Chromium processes 0 → 0; fds 32 → 32 |
| Browser crash | detected in ~40 ms, recovered in ~123 ms, session usable afterwards |
| Cancellation | p50 ~41 ms |

One machine, one run, a local app: these numbers show order of magnitude and the absence of leaks under
this load, not capacity on real websites.

## Bugs found during hardening (all fixed, regression-tested)

| # | Severity | Bug | Regression test |
|---|---|---|---|
| H1 | Critical | Agents could widen their own network policy (any origin; private networks on) | `security/network` 1–2 |
| H2 | Critical | DNS lookup failures failed open; cached answers allowed rebinding | `security/network` DNS |
| H3 | High | Service-worker block bypassable via `ServiceWorkerContainer.prototype.register.call` | `security/network` service workers |
| H4 | High | Risk decided by labels only; innocent labels triggered destructive writes | `security/risk` |
| H5 | High | Commands inherited the server environment (tokens, keys) | `security/commands` |
| H6 | High | Tokens accepted in URLs; plain HTTP on any interface | `security/transport` |
| H7 | Medium | Postgres: `SET TRANSACTION READ WRITE` in a multi-statement string escaped the read-only transaction | `integration/connectors` postgres |
| H8 | Medium | Artifact store without an explicit key wrote plaintext even with a key configured (introduced and caught on this branch) | `unit/evidence` |
| H9 | Medium | Closed sessions were never swept by retention | `security/artifacts` retention |
| H10 | Medium | Unreachable destination reported as a successful navigation with HTTP 502 (proxy's synthetic response) | `integration/reliability` network interruption |
| H11 | Low | A log field named `level` overwrote the log level | `unit/log` |
| H12 | Medium | `run_as` reported as isolation although an unprivileged server cannot switch uid | `security/isolation` doctor test |
| H13 | High (availability) | Found by the first CI run: on Chrome for Testing 153, the build Playwright 1.63 downloads, the redirect guard's CDP `Fetch` client made Chromium drop the egress proxy's 407 challenge, so every request failed. The dev container's Chromium 158 did not show it. The guard now answers only its own proxy's challenge | `security/network`: "proxy credentials are given only to the session proxy…" plus the whole suite on 153 |

## NOT TESTED / known limitations

| Area | Status |
|---|---|
| Firefox, WebKit | NOT TESTED — binaries not installed and not downloadable here. Reported as `verification.security_suite: not_tested`, without the CDP redirect guard. See [capability-matrix.md](capability-matrix.md) |
| systemd unit, Docker image/compose | Syntax-checked only (`systemd-analyze verify`); not run under systemd or Docker here |
| Allow-listed commands under `--profile production` | Blocked by design: needs a separate runner service (not built). See [deployment.md](deployment.md#10-known-deployment-blockers-and-limitations) |
| Attaching to an existing browser (`connect_endpoint`, `--allow-cdp-connect`) | Implemented, NOT TESTED |
| Headed mode (`--headed`) | NOT TESTED (no display here) |
| Real public websites | NOT TESTED — no internet here; heavy sites, bot protection, CAPTCHAs unknown |
| `drag`, `dblclick`, `geolocation`, `offline`, `reduced_motion` emulation | Implemented, NOT TESTED |
| Session expiry through the full stack | NOT TESTED (retention sweep is tested) |
| Console Pause/Resume/Cancel buttons | Endpoints tested via REST; buttons not clicked in a test |
| Closed shadow roots, canvas/WebGL contents, PDF viewer | Unsupported: not observable via DOM; coordinate actions are the fallback |
| Scale beyond one process / 8 sessions | NOT TESTED; single-process design |
| Windows / macOS | NOT TESTED |
