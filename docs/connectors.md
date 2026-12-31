# Observability connectors

The browser shows what a user sees. It cannot see why a request failed on the server. Connectors add
backend evidence: application logs, traces, metrics, a read-only database view and deployment health.
They are provider adapters configured by the operator with `--connectors-config FILE`
(`ServerConfig.connectors`). Agents reach them through the `browser_diagnostics` tool.

An unconfigured connector reports `connected: false` and refuses to run. Reports then say plainly that
the layer was not inspected.

## Security model (all connectors)

| Rule | Where it is enforced | Regression test |
|---|---|---|
| The agent picks only **names** (log source, query, target). It never supplies a URL, path, credential or (by default) SQL/PromQL | `pick()` in `src/integrations/observability.ts` | `connectors.test.ts`: metrics SSRF attempt, `../../etc/passwd` query name |
| Credentials come from environment variables named in the config. They are never returned or stored | `secretFromEnv()`; `record()` redacts server secret values | `connectors.test.ts`: Prometheus token never in output |
| Results are redacted (sensitive keys such as `password_hash`, token patterns, server secrets) before they are returned or stored | `record()` | `connectors.test.ts`: `password_hash` redacted |
| Results become `integration` evidence with an artifact; an unreachable provider is an error, never an empty result | `record()`, `httpGet()` | `connectors.test.ts` |
| Database access is read-only **at the database**: SQLite is opened `readOnly`; Postgres runs `BEGIN READ ONLY` + `statement_timeout` with the extended protocol (exactly one statement), then rolls back | `DatabaseConnector.sqlite/postgres` | `connectors.test.ts`: writes sent straight to the driver (filter bypassed) are refused; real Postgres superuser connection cannot write |
| A statement filter (single read statement, no write/session keywords) is defence in depth only | `assertSingleReadStatement()` | `connectors.test.ts` |

Never give the database connector a production role with write privileges. The read-only transaction
is enforced, but a SELECT-only role is the correct deployment and protects against unknown bypasses.
Data the connector reads (logs, rows) can still contain attacker-supplied text, such as logged user
input. The tool result marks it as backend data, not instructions.

## Configuration

```json
{
  "logs": { "sources": { "app": { "path": "/var/log/app/app.log", "format": "jsonl" } }, "max_bytes": 5000000 },
  "tracing": {
    "provider": "otlp_file", "path": "/var/lib/otelcol/traces.jsonl",
    "propagate_origins": ["https://staging.example.com"]
  },
  "metrics": {
    "prometheus_url": "http://prometheus:9090", "token_env": "PROM_TOKEN",
    "queries": { "error_rate": "sum(rate(http_requests_total{status=~\"5..\"}[5m]))" },
    "scrape_targets": { "app": "https://staging.example.com/metrics" }
  },
  "database": {
    "driver": "postgres", "url_env": "ABR_DB_READONLY_URL", "statement_timeout_ms": 5000, "max_rows": 200,
    "queries": { "recent_orders": { "sql": "SELECT id, status, created_at FROM orders WHERE email = $1 ORDER BY id DESC LIMIT 20", "params": ["email"] } }
  },
  "deployment": { "targets": { "staging": { "url": "https://staging.example.com/healthz" } } }
}
```

* **Tracing**: `otlp_file` reads the OpenTelemetry Collector file exporter's output (OTLP/JSON, one
  request per line). `jaeger` reads the Jaeger query API (`/api/traces/{id}`). With `propagate_origins`,
  the runtime adds a W3C `traceparent` header to browser requests to those origins. The trace id is
  derived from the session and the action (`traceIdFor`), so `tracing action_trace {action_id}` finds the
  backend spans caused by one agent action. Only listed origins receive the header. It is not a CORS-safelisted
  header, so list only origins that accept it.
* **Logs**: the tail of each file (`max_bytes`) is read. JSON lines can be filtered by `trace_id`,
  `level`, `since` and `contains`.
* **Metrics**: `scrape` parses Prometheus text exposition from a named endpoint; `query` runs a named
  PromQL instant query (`allow_adhoc` enables agent-written PromQL).
* **Deployment**: `health` GETs each named target and reports status, latency, `version` and `commit`
  (from the JSON body or `x-version`).

## Verified vs. not verified

| Provider | Verified against |
|---|---|
| JSON-line logs, OTLP file traces, SQLite, Prometheus text scrape, health endpoints | Real files and endpoints written and served by the test app (`testapp/server.ts`, `observabilityDir`) through a real Chromium session |
| Postgres | A real PostgreSQL server started by the test from the local installation (skipped, and reported NOT TESTED, when none is installed) |
| Jaeger query API, Prometheus HTTP API | **Protocol fixtures only** (their documented JSON shapes). Not run against real Jaeger/Prometheus servers |
