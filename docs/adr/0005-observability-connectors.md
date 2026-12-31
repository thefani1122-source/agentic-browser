# ADR 0005 — Observability connectors: read-only, operator-configured, evidence-labelled

Status: accepted · Date: 2026-12-12

## Context

Browser behaviour alone cannot prove that a backend did the right thing. Agents need logs, traces,
metrics, deployment health and database state, but must never get write access to a database or see
connector credentials.

## Decision

- Connectors are configured by the operator (`--connectors-config`); credentials come from environment
  variables named in that file. The agent passes only connector and query **names** plus bound params.
- Database: SQLite opened `readOnly`; Postgres runs every query in `BEGIN READ ONLY` with
  `statement_timeout`, over the extended protocol (single statement only), then `ROLLBACK`. Ad-hoc SQL is
  off unless enabled and still passes a single-read-statement check. **Use a read-only DB role** — that is
  the boundary independent of ABR.
- Found on this branch: over the simple query protocol, `SET TRANSACTION READ WRITE; …` inside a
  multi-statement string escaped the read-only transaction on real Postgres. Fixed by the extended
  protocol; regression test runs against a real Postgres 16.
- Results pass through the redactor and are stored as evidence with `source: 'integration'`; reports
  raise their assurance level only from such evidence, never from agent claims.
- A `traceparent` derived from session and action ids is injected only for operator-listed origins, so
  the agent can fetch the backend trace of its own action.
- Unconfigured connectors report `connected: false`.
