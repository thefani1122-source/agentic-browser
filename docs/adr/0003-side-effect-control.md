# ADR 0003 — Side-effect control: behavioural write guard and operator-only approvals

Status: accepted · Date: 2026-12-12

## Context

v0.1 classified an action's risk from its label ("Pay", "Delete", …). A label is page content and
therefore attacker-controlled: "OK" in a delete dialog, "Continue" on a transfer form, or an unlabelled
submit all looked harmless.

## Decision

1. **Risk from context, not only labels**: dialog text, form method and action target, cross-origin
   password posts and downloads feed `classifyRisk` (`src/policy/risk.ts`).
2. **Behavioural write guard** (`Session.writeGuardCheck`): while an action runs, any non-GET request to a
   non-test origin is held. Below `external_side_effects` the action returns `WRITE_BLOCKED` and the
   request never leaves the browser; at that level it needs an approval. This judges what the page
   *does*, so mislabelled controls are caught. Modes: `actions` (default), `strict` (also background
   writes), `off` (refused by the production profile).
3. **Approvals are decided only on the operator channel** (operator token over HTTP, or the console).
   No agent tool can approve. Each approval is bound to session, page URL, action, resolved target and
   value, used once, and expires.
4. A `confirm()` whose text raises risk is dismissed even if the agent armed "accept".

## Consequences

- Some legitimate writes during `interact` sessions now need a higher level or an approval; the result
  names the held request so the agent can explain why.
- Adversarial test 17 shows forged, pending, re-targeted, cross-session and replayed approvals produce
  zero backend writes.
