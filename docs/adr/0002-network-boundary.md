# ADR 0002 — Network boundary: server-enforced intersection and an egress proxy

Status: accepted · Date: 2026-12-12 · Branch: `hardening/security-production-readiness`

## Context

v0.1 let the agent pass `allowed_origins` and a `block_private_networks` flag at session creation, and
enforced them with Playwright's `context.route` plus a CDP redirect guard. Review on this branch found:

- **The agent could widen its own network access** (any origin, or private networks off). The policy was
  advisory toward the very party it was meant to constrain.
- **DNS failures failed open** and answers were cached, so a rebinding host could pass the check and
  then resolve elsewhere.
- **Page-level interception has gaps**: Playwright never routes redirect hops, OOPIF and worker traffic
  needs separate handling, and `serviceWorkers: 'block'` was bypassable through
  `ServiceWorkerContainer.prototype.register.call` (found by a test on this branch).

## Decision

1. **Effective policy = server maximum ∩ operator task grant ∩ agent request.** Agents may only narrow.
   Any attempt to widen returns `POLICY_ESCALATION_DENIED`. Private, loopback, link-local and metadata
   destinations need an explicit operator grant for that exact origin; `*` never covers them
   (`src/policy/network.ts`, `src/policy/ip.ts`).
2. **Every browser connection goes through a per-session authenticated egress proxy**
   (`src/network/egress-proxy.ts`). It resolves the name itself, checks **every** answer, fails closed
   on resolver errors, and dials the validated IP — so the check and the connection use the same
   address. Chromium is started with flags that stop it from resolving names itself, force WebRTC
   through the proxy and disable QUIC.
3. The route layer, CDP redirect guard and a prototype-level service-worker block stay as defence in
   depth. The security suite runs every attack **with those browser layers disabled** too
   (`ABR_TEST_DISABLE_BROWSER_GUARDS=1`), proving the proxy alone holds.
4. A test only passes if the **prohibited destination's own server recorded zero connections**. A
   request that was blocked after it reached the destination is a failure.

## Consequences

- Operators must grant private origins explicitly (`--private-origin`, or task grants over the operator
  API). Local development keeps working through `--test-origin` / `--allowed-origin` on the CLI, which
  is operator input.
- One more hop per request (measured: navigate p50 ~370–390 ms on the local test app with 8 concurrent
  sessions; see test-results).
- An unreachable destination now fails as `CONNECTION_FAILED` instead of the proxy's synthetic 502, so
  agents do not mistake a network fault for an application error (fixed on this branch).
- Non-Chromium engines get the proxy but not the CDP redirect guard; they are reported `not_tested`.
