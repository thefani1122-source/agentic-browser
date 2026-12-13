# Capability matrix

What each engine supports, and what has been **verified**. A capability is listed as supported only
where the code implements it. A capability marked verified has been exercised by this repository's
tests on that engine. The runtime reports the same thing per session in `capabilities` (from
`browser_session_create`), including `verification.security_suite`.

Engines installed where the recorded test runs happened: **Chromium only**. Firefox and WebKit were
not installed, and their download host is not reachable from the build environment. Nothing below has
been run on them.

Chromium builds verified: **Chromium 158.0.8127.88** headless shell (development container) and **Chrome for
Testing 153.0.8010.12** headless shell, the build Playwright 1.63 installs (GitHub Actions, and locally).
The two behave differently: 153 drops a proxy auth challenge when a second CDP `Fetch` client is enabled
(fixed; see test-results H13). Run the suites again when you change the Chromium build.

| Capability | Chromium | Firefox | WebKit | Implemented by |
|---|---|---|---|---|
| Navigation, tabs, popups, frames, dialogs, downloads, uploads | ✅ verified | ⚠️ implemented, not tested | ⚠️ implemented, not tested | Playwright |
| Semantic targeting, observation, accessibility snapshot | ✅ verified | ⚠️ not tested | ⚠️ not tested | Playwright + in-page scripts |
| Network/console/page-error capture | ✅ verified | ⚠️ not tested | ⚠️ not tested | Playwright events |
| Viewport, device, color-scheme, geolocation, offline emulation | ✅ verified | ⚠️ not tested | ⚠️ not tested | Playwright context options |
| Playwright trace | ✅ verified | ⚠️ not tested | ⚠️ not tested | Playwright |
| Cross-origin iframe (OOPIF) inspection | ✅ verified | ❌ not claimed | ❌ not claimed | CDP |
| Browser log entries, lifecycle events, performance metrics, performance trace | ✅ verified | ❌ unsupported (needs CDP) | ❌ unsupported (needs CDP) | CDP adapter (allow-listed methods) |
| CPU / network throttling, runtime mobile emulation, timezone override | ✅ verified | ❌ unsupported (needs CDP) | ❌ unsupported (needs CDP) | CDP adapter |
| Attach to an existing browser (`connect_endpoint`) | ✅ (operator must allow) | ❌ unsupported | ❌ unsupported | CDP |
| **Network boundary: per-session egress proxy** | ✅ verified (adversarial suite, incl. proxy-only mode) | ⚠️ configured, **not tested** | ⚠️ configured, **not tested** | `src/network/egress-proxy.ts` |
| Network boundary: route layer, service-worker guard | ✅ verified | ⚠️ configured, not tested | ⚠️ configured, not tested | `src/session/session.ts` |
| Network boundary: CDP redirect guard | ✅ verified | ❌ unavailable | ❌ unavailable | CDP |
| Browser DNS disabled, WebRTC proxied-only, no QUIC | ✅ (launch flags) | ❌ unavailable (flags are Chromium-only) | ❌ unavailable | `CHROMIUM_HARDENING_ARGS` |
| Behavioural write guard | ✅ verified | ⚠️ configured, not tested | ⚠️ configured, not tested | route layer |
| OS sandbox verification (seccomp + no_new_privs read from `/proc`) | ✅ verified (unprivileged user) | ❌ not implemented | ❌ not implemented | `src/isolation/probe.ts` |
| WebDriver BiDi | ❌ not implemented | ❌ not implemented | ❌ not implemented | — |
| Persistent profiles | ❌ by design (ephemeral sessions) | ❌ | ❌ | — |

## Consequences

- Sessions on Firefox or WebKit get a creation warning, and `capabilities.verification.security_suite`
  is `not_tested`. Do not point them at untrusted sites until `tests/security` has run on that engine.
- CDP-only tools (`browser_trace` performance traces, throttling, timezone) return `UNSUPPORTED` on
  other engines. They are never silently ignored.
- To claim another engine: install it (`npx playwright install firefox webkit`), parameterise
  `tests/security/network.test.ts` and `tests/security/risk.test.ts` by engine, and record the results
  in `docs/test-results.md`.
