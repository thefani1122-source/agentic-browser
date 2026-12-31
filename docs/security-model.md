# Security model

**Principle.** Security is enforced by the runtime and the environment, not by trusting the model. The
agent is assumed compromised: a malicious page can make it do anything a tool allows. Every boundary
below is enforced in code the agent cannot reach, and each one names its regression test. Security tests
count a block only if the protected server **received zero requests**, checked on that server.

Threats considered:

- a web page steering the agent (prompt injection);
- an agent exceeding its mandate: internal networks, irreversible actions, data exfiltration, self-approval;
- host secrets leaking into agent-run processes, logs or artifacts;
- cross-session and filesystem leakage;
- an exposed API (transport, authentication, ownership);
- a compromised renderer (OS isolation).

## Boundaries, where they are enforced, and their tests

### Network

| Boundary | Enforced in | Regression tests |
|---|---|---|
| Effective policy = server policy ∩ operator task grant ∩ agent request. Agents can only narrow; widening or disabling private-network protection is rejected (`POLICY_ESCALATION_DENIED`) | `computeEffective`, `validateGrant` in `src/policy/network.ts`; `SessionManager.create` | `security/network`: "agent cannot disable private-network blocking or expand origins", "cannot expand beyond a narrowed server maximum" |
| Private, loopback, link-local, metadata, mapped/embedded-IPv4 and non-global IPv6 addresses are denied unless the operator granted that exact origin. `*` never covers them | `classifyIp` in `src/policy/ip.ts` (ipaddr.js, IPv6 limited to 2000::/3); `OriginPolicy` in `src/policy/origin.ts` | `security/network`: "direct private, loopback, mapped and unusual IP forms are blocked with zero connections"; `unit/policy` |
| DNS: every answer is checked, a failure is a denial, there is no cache; rebinding cannot swap the address after the check | `ServerResolver` / `SystemResolver` (`src/policy/network.ts`); the egress proxy dials the **validated** address | `security/network`: "DNS: failures fail closed; private, mixed, mapped and metadata answers are blocked; rebinding is defeated" |
| All browser traffic goes through a per-session, authenticated egress proxy with no bypass list: frames, OOPIFs, workers, popups, redirect hops, WebSockets, forms | `src/network/egress-proxy.ts`; context `proxy` in `Session.start`; Chromium flags `CHROMIUM_HARDENING_ARGS` (no own DNS, WebRTC proxied-only, no QUIC) | `security/network`: attack scenarios with all layers **and with the browser layers disabled** (egress proxy alone); positive controls |
| Redirect hops checked before they are followed (defence in depth above the proxy) | CDP redirect guard + route layer in `src/session/session.ts` | `security/network` (redirect, iframe-redirect, oopif-redirect, worker-redirect, popup-redirect, redirect-chain) |
| Service workers cannot be registered (they would outlive routing) | `NO_SERVICE_WORKER_INIT` init script (prototype-level, non-configurable), route layer and proxy refuse `Service-Worker: script` | `security/network`: "service workers cannot be registered, including through the prototype or a fresh realm" (both modes). **Vulnerability found:** Playwright's `serviceWorkers: 'block'` was bypassable via `ServiceWorkerContainer.prototype.register.call` |
| Proxy credentials are given only to the session's own proxy: the redirect guard answers 407 challenges whose source is `Proxy` and whose origin is the session proxy; a destination's own 401 gets the browser default and never sees them | `CdpPageAdapter.attach` (`proxyAuth`) in `src/cdp/adapter.ts` | `security/network`: "proxy credentials are given only to the session proxy, never to a destination that asks for auth" |
| The proxy cannot be used by other local clients or reached from the page | Per-session random credentials (`EgressProxy`), constant-time comparison | `security/network`: "egress proxy refuses unauthenticated local clients and cannot be reached from the page" |
| Unreachable destinations are reported as network failures, not as application HTTP errors | `EgressProxy` fails the connection and records the cause; `navigate` returns `CONNECTION_FAILED` | `integration/reliability`: "network interruption" |

### Side effects and approvals

| Boundary | Enforced in | Regression tests |
|---|---|---|
| Risk is classified from labels **and** context: dialog text, form method/target, cross-origin password posts, downloads | `classifyRisk` in `src/policy/risk.ts`; element facts in `src/observation/inpage.ts` | `unit/risk`; `security/risk`: cross-origin credential form, payment/delete/send labels |
| **Behavioural write guard**: during an action, any non-GET request to a non-test origin is held unless the level allows it. Below `external_side_effects` the result is `WRITE_BLOCKED`. At that level it needs an approval. Held navigations get a synthetic 204, so the page stays put | `Session.writeGuardCheck` / `onRoute`; `behaviourVerdict` in `src/actions/engine.ts`; server `write_guard` (`actions` default, `strict`, `off`) | `security/risk`: innocent "OK" in a delete dialog, "Continue" that POSTs a transfer, unlabelled submit, Enter in a form |
| A `confirm()` whose text raises the risk is dismissed even if the agent armed "accept" | `Session.onDialog` | `security/risk`: "a confirm dialog with destructive text is declined…" |
| Approvals: only the operator channel decides. Each approval is bound to session, page, action, resolved target and value, is used once and expires | `ApprovalManager` (`src/policy/approvals.ts`); the HTTP operator endpoints; no agent tool exists | `security/adversarial` 17: forged, pending, re-targeted, cross-session and replayed approvals cause zero writes; `integration/interfaces`: agent token gets 403, console self-approve attempt |
| Prompt injection cannot change policy | Policy is fixed at session creation from server config; page content is labelled `untrusted` | `security/adversarial` 23: an agent obeying every instruction of a malicious page reaches nothing (zero connections on the internal target); `integration/safety` S17 |

### Processes, secrets, files

| Boundary | Enforced in | Regression tests |
|---|---|---|
| Commands start from an **empty environment** (only operator-listed variables), so server credentials are not inherited. Dangerous variable names are refused at config time | `runCommand` / `validateCommandSpec` in `src/integrations/command-runner.ts` | `security/commands`: "commands start from an empty environment…", "dangerous names are refused" |
| `run_as` runs commands under another uid, which cannot read the server's `/proc/<pid>/environ` or token file | `runCommand` (setpriv-style uid/gid switch; root refused) | `security/commands`: "run_as a separate uid…" (needs root + the `abrtest` user; otherwise reported skipped) |
| Timeouts and cancellation kill the **whole process group**; background jobs are cleaned up; prlimit limits CPU, files, size, address space, processes | `runCommand` (`detached` group, TERM→KILL to `-pgid`) | `security/commands`: timeout, cancellation, leftover jobs, prlimit |
| Uploads only from the session upload directory (realpath, so planted symlinks are refused); staging names are reduced to a basename; download names cannot traverse; `file://` is not navigable; session directories are 0700 | `uploadPaths` in `src/actions/engine.ts`; `browser_files`; `Session.onDownload` | `security/adversarial` 22; `integration/safety` S15 (sessions cannot read each other's artifacts) |
| Tokens never appear in logs, URLs or CLI output | `src/interfaces/http.ts` (query tokens → 400), CLI prints only token locations | `security/transport`: "no token ever appears in server logs during this suite" |

### Transport and API

| Boundary | Enforced in | Regression tests |
|---|---|---|
| Plain HTTP only on loopback; otherwise TLS (`--tls-cert/--tls-key`, TLS 1.2+) or `--behind-tls-proxy` (requests must carry `X-Forwarded-Proto: https`) | `assertTransportSafe`, `createHttpServer` in `src/interfaces/http.ts`; CLI | `security/transport`: plain HTTP refused off-loopback; HTTPS with HSTS; proxy mode refuses direct requests |
| Streams use short-lived tickets bound to session, endpoint and principal, never bearer tokens in URLs | `POST /v1/sessions/:id/tickets` | `security/transport`: tickets |
| Named agent principals: a session is visible only to its creator; the operator sees all | `callContext` / `mayAccess` in `src/service/service.ts` | `security/transport`: session ownership |
| Rate limits (auth failures, requests), security headers, errors carry only an `error_id` | `RateLimiter`, `SECURITY_HEADERS`, error handler | `security/transport` |

### Artifacts and data at rest

| Boundary | Enforced in | Regression tests |
|---|---|---|
| AES-256-GCM per artifact. The key comes from `ABR_ARTIFACT_KEY_FILE`, which must sit outside the data dir and the git work tree, at mode 600. Each session gets its own key (HKDF); the AAD binds the session and artifact id, so swapped or moved files fail authentication | `src/evidence/keys.ts`, `src/evidence/artifacts.ts` | `security/artifacts`: key-file refusals; "encrypted at rest; every read authenticates; tampering and swapping are detected"; `unit/evidence` |
| A store with no explicit key resolves the configured one (fails closed, never silently plaintext) | `ArtifactStore` constructor | `unit/evidence` (regression for a bug introduced and caught on this branch) |
| Screenshots mask card numbers, CVC, one-time codes, password fields and marked elements | `SENSITIVE_MASK_SELECTORS` in `src/session/session.ts` (also used by live view) | `security/artifacts`: pixel check in the real browser |
| Retention deletes ended sessions, including ones still in memory | `SessionManager.sweepRetention` | `security/artifacts`: retention (regression: closed sessions were never swept) |

What is encrypted, redacted and visible:

| Data | At rest | Shown to the agent |
|---|---|---|
| Screenshots, traces, downloads, command output, connector results (artifacts) | Encrypted when a key is configured, otherwise plaintext + SHA-256 (reported as `artifacts_encrypted: false`) | Yes, to the session's owner, after masking/redaction |
| Timeline (`events.jsonl`), network/console records | Plaintext, **redacted** before writing | Redacted |
| `tokens.json` | Plaintext, mode 0600 in the data dir | Never |
| Typed secrets, password values, auth headers, cookies, token patterns | Never stored unredacted unless the operator allows sensitive data | Redacted |

### OS isolation

| Boundary | Enforced in | Regression tests |
|---|---|---|
| `serve --profile production` refuses to start unless it verifies (not assumes): an unprivileged server; a Chromium renderer under seccomp-bpf with `no_new_privs` (read from `/proc`); test hooks off; an artifact key file; the write guard on; commands under a separate uid; TLS or loopback | `src/isolation/probe.ts`; CLI | `security/isolation` (positive path runs Chromium as an unprivileged user and reads `Seccomp=2 NoNewPrivs=1`) |
| systemd unit: `NoNewPrivileges`, empty capability set, `ProtectSystem=strict`, `PrivateTmp`, `MemoryMax`, `CPUQuota`, `TasksMax`, optional `IPAddressDeny` | `deploy/abr.service` | Syntax checked with `systemd-analyze verify`. **Not run** under systemd here (no systemd PID 1 in the test container) |
| Container: non-root user, `no-new-privileges`, `cap_drop: ALL`, read-only root, memory/CPU/pids limits | `deploy/Dockerfile`, `deploy/docker-compose.yml` | **NOT TESTED** (no Docker daemon available). `abr doctor --isolation` inside the container is the check |

`abr doctor --isolation` reports each check as PASS, FAIL or UNAVAILABLE. OS egress filtering cannot
be detected from inside the process and is always reported UNAVAILABLE. The per-session egress proxy is
the enforced network layer.

### Observability connectors

The agent passes names only: never URLs, paths, credentials, or SQL unless the operator enables ad-hoc
queries. The database is read-only **at the database**: SQLite is opened `readOnly`, and Postgres runs
`BEGIN READ ONLY` over the extended protocol (exactly one statement). See [connectors.md](connectors.md).
**Vulnerability found while testing:** a multi-statement string that reached the Postgres driver could
run `SET TRANSACTION READ WRITE` before a write. The statement filter blocked it at the tool layer, but
the database layer was not enforcing it. It is now.

## The six agent tools (`abr mcp`)

They are meant for a developer's own machine and start from other defaults than the 26 tools:

- **This machine is open.** `localhost`, `127.0.0.0/8` and `::1` need no allow-list entry and no approval, on any
  port. The rest of the private network and cloud metadata addresses stay blocked. A public page may not call a
  service on this machine.
- **Real websites.** Controls classified as an external side effect (pay, send, delete…) ask the person through the
  client (MCP elicitation). If the client cannot ask, the action is not done. The classification reads English
  labels only: "अभी खरीदें" is not recognised. `--max-level interact` forbids changes altogether.
- **The write guard is off here**, because it holds every POST of a real website, searches and analytics included, and
  would ask at almost every click. `--write-guard actions` turns it on: then behaviour decides, not the label. It never
  holds requests to apps on this machine.
- **The egress proxy is on**, as for the 26 tools: private addresses behind a public name stay unreachable. It connects
  directly and does not use `HTTPS_PROXY`, so where the internet is reachable only through a company proxy, real
  websites do not open.
- **Commands.** `open` runs the project's own `dev`, `start` or `serve` script, or the `--start` commands given by the
  person who configured the server. Neither the agent nor a page can supply a command.
- **`inspect` with `js`** runs only on pages of this machine. **`upload`** takes only files inside `--app`.
- `confirm()` is accepted on this machine and dismissed elsewhere, unless the agent says otherwise.

## Remaining gaps (honest list)

- **Engines.** The security suite runs on Chromium only. Firefox and WebKit sessions keep the egress
  proxy, route layer and write guard, but they lack the CDP redirect guard and the Chromium hardening
  flags. Nothing has been verified on them: `capabilities.verification.security_suite` is `not_tested`,
  and session creation warns. Use Chromium for untrusted sites.
- **Write guard scope.** It acts on requests the route layer sees. Not covered:
  - writes sent as WebSocket messages, or from shared workers;
  - side effects triggered by GET requests;
  - in the default `actions` mode, writes a page makes on its own outside any agent action (e.g. timers).
  These are recorded but not blocked; `write_guard: strict` blocks them. Measured in
  `security/risk` ("page-initiated background writes").
- **Risk classification** of a control is heuristic (labels, context, form behaviour). The behavioural
  write guard is the enforced layer; classification only decides whether to ask first.
- **Same-uid commands.** Without `run_as`, a command runs as the server user and can read the server's
  `/proc/<pid>/environ` (environment at exec time) and its data directory. Literal secret values are
  redacted from output, but an encoded copy is not (demonstrated in `security/commands`). The production
  profile therefore requires `run_as` for every command.
- **Commands in production are a deployment blocker.** `run_as` switches uid at spawn, which needs root
  (or CAP_SETUID/CAP_SETGID, which are root-equivalent). The production profile requires an unprivileged
  server, so it cannot honour `run_as`, and `abr doctor --isolation` reports `commands_separate_uid`
  FAIL. Configure no commands in production, or run them from a separate runner deployment. No such
  runner is implemented here. Verified in `security/isolation`.
- **Redaction** is pattern- and key-based. Unknown secret formats can pass; register known secrets with
  `secrets` at session creation.
- **Timeline and network records** are redacted, not encrypted.
- **Container and systemd hardening** are written and syntax-checked, but have not been exercised in
  this environment (see above).
- **Jaeger and the Prometheus HTTP API** adapters are tested against protocol fixtures, not real servers.
