# Security model

Threats considered: a web page trying to steer the agent (prompt injection), an agent exceeding its
mandate (irreversible actions, data exfiltration, reaching internal networks), leakage of secrets into
logs/outputs, and cross-session leakage. Each protection below names the test that exercises it against
real Chromium.

| Protection | How | Tested in |
|---|---|---|
| Ephemeral, isolated sessions | One browser + fresh context per session; no profile import, ever; service workers blocked | S15 |
| Origin allow-list | Every request, WebSocket, and **redirect hop** checked; `*` never includes private/loopback ranges; cloud metadata always denied; DNS-to-private detected | S1, S13, S17, unit |
| Permission levels | `observe < interact < test_mutation < external_side_effects`; server ceiling (`--max-level`) caps requests | S4, S16 |
| Human approval for external actions | Per-action approval bound to session, page origin+path, action, resolved target and value digest; single use; 10-min expiry; only the operator token/console can decide — no agent tool exists for it, and an agent clicking "Approve" in the console is itself an external action | S16, interfaces |
| Delete-like actions | Mutation only when every allowed origin is a declared test origin (`side_effect_policy: test-data-only`); otherwise external | S6, unit |
| Budgets | Max actions, tabs, duration, artifact bytes, download/upload sizes | S16, unit |
| Redaction | Auth/cookie headers, token patterns (Bearer, JWT, sk/pk keys, GitHub, AWS, Slack), sensitive JSON/form fields, URL params, registered secret literals, typed passwords; password inputs masked in screenshots | S8 (also checks disk), S11 (pixel check), interfaces |
| Untrusted page content | Every page-derived field labelled `untrusted`; page text cannot change policy; tools that reveal secrets require server permission | S17 |
| Task-scoped files | Uploads only from the session upload dir (realpath checked); downloads saved into the session dir with size caps | S14 |
| CDP restriction | Only allow-listed methods via the adapter; crash hooks only with `ABR_ENABLE_TEST_HOOKS=1` | unit (adapter), S18 |
| Transport | REST binds 127.0.0.1; separate agent/operator bearer tokens (`tokens.json`, mode 0600); query tokens only for SSE/live image; Playwright talks to Chromium over a pipe, not a TCP debugging port | interfaces |
| At rest | Artifacts immutable + SHA-256 verified; optional AES-256-GCM with `ABR_ARTIFACT_KEY`; retention sweep (24h default) | unit |
| Cancellation | Operator pause/resume/cancel; cancel closes the browser and stops postcondition waits | S19 |

## The six agent tools (`abr mcp`)

They are meant for a developer's own machine and start from other defaults than the 26 tools:

- **This machine is open.** `localhost`, `127.0.0.0/8` and `::1` need no allow-list entry and no approval, on any
  port. The rest of the private network and cloud metadata addresses stay blocked. A public page may not call a
  service on this machine.
- **Real websites.** Controls classified as an external side effect (pay, send, delete…) ask the person through the
  client (MCP elicitation). If the client cannot ask, the action is not done. The classification reads English
  labels only: "अभी खरीदें" is not recognised. `--max-level interact` forbids changes altogether.
- **Commands.** `open` runs the project's own `dev`, `start` or `serve` script, or the `--start` commands given by the
  person who configured the server. Neither the agent nor a page can supply a command.
- **`inspect` with `js`** runs only on pages of this machine. **`upload`** takes only files inside `--app`.
- `confirm()` is accepted on this machine and dismissed elsewhere, unless the agent says otherwise.

## Known gaps (honest list)

- **Redirect-hop and network enforcement inside cross-origin iframes (OOPIFs) and workers** relies on
  Playwright routing plus the post-navigation check; the CDP redirect guard is attached to the page
  target only. Redirect hops issued *from* an allowed cross-origin iframe are not individually checked.
- **Popups**: the redirect guard attaches when the popup is registered; a redirect in the popup's very
  first navigation can race it (the post-navigation check still blanks a disallowed result).
- Risk classification is lexical (control text, form submit labels). A destructive button labelled
  innocuously ("OK") is classified `interaction`. Callers can raise risk with `declared_risk`; they cannot
  lower it.
- Redaction is pattern-based and cannot recognise every secret format; register known secrets with
  `secrets` at session creation.
- No OS-level sandboxing or cgroup quotas beyond Chromium's own sandbox; run the server as an unprivileged
  user (the test environment runs as root, which Chromium tolerates only with its sandbox adjustments).
- The REST API has no TLS; bind to loopback or put a TLS proxy in front.
