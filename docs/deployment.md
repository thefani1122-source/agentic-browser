# Deployment guide

This guide is for running ABR somewhere other than a developer laptop. Read
[security-model.md](security-model.md) first: it lists which boundaries are verified and which are not.

> **Status.** ABR on Linux + Chromium has passed its unit, integration, security and adversarial suites
> (see [test-results.md](test-results.md)). The systemd unit and container files have **not** been run
> under systemd or Docker in this repository's test environment. Allow-listed test commands cannot run
> under the production profile yet (see "Known deployment blockers"). Treat a first deployment as a
> staged rollout, not a turnkey production install.

## 1. Requirements

| Item | Requirement |
|---|---|
| OS | Linux x86-64 with unprivileged user namespaces enabled (Chromium sandbox). On Ubuntu 24.04+: `sysctl kernel.apparmor_restrict_unprivileged_userns=0` or an AppArmor profile for Chromium |
| Node | 22.x (uses `node:sqlite`) |
| Browser | Chromium from Playwright 1.63 (`npx playwright install --with-deps chromium`). Firefox/WebKit are **not verified** |
| User | A dedicated unprivileged user (`abr`). The production profile refuses to run as root |
| Key | A 32-byte artifact key in a file outside the data directory and outside any git work tree, mode 600 |
| TLS | Either `--tls-cert/--tls-key` or a TLS-terminating reverse proxy with `--behind-tls-proxy` |

## 2. Build

```bash
npm ci
```

```bash
npm run build
```

```bash
PLAYWRIGHT_BROWSERS_PATH=/opt/abr/browsers npx playwright install --with-deps chromium
```

## 3. Secrets

- **Artifact key**: `openssl rand -hex 32 > /etc/abr/artifact.key`, owned by `abr`, mode 600. Set
  `ABR_ARTIFACT_KEY_FILE=/etc/abr/artifact.key`. The server refuses a key inside the data dir or a git work
  tree, or one readable by group/other. Losing the key makes stored artifacts unreadable (by design).
- **API tokens**: generated on first start into `<data-dir>/tokens.json` (mode 600): one `agent` token,
  one `operator` token. Optional named agents: add `"agents": {"ci": "<≥24 chars>", "bot": "…"}`; each
  sees only its own sessions. Tokens may instead come from `ABR_AGENT_TOKEN` / `ABR_OPERATOR_TOKEN`.
  The server never prints token values, never accepts them in URLs, and logs only principal names.
- Give the **operator** token only to humans who approve actions. Anyone holding it can approve.
- Connector credentials (database URLs, Jaeger/Prometheus tokens) are read from environment variables
  named in the connectors file; the agent never sees them. Use a **read-only** database role.

## 4. Start under systemd (recommended)

`deploy/abr.service` contains the install steps in its header. It runs:

```
node dist/src/interfaces/cli.js serve --profile production --chromium-sandbox --host 127.0.0.1 --port 8787
```

with `NoNewPrivileges`, an empty capability set, `ProtectSystem=strict`, `PrivateTmp`, `MemoryMax`,
`CPUQuota` and `TasksMax`. Before enabling it, run the isolation check **as the abr user**:

```bash
sudo -u abr ABR_ARTIFACT_KEY_FILE=/etc/abr/artifact.key node /opt/abr/dist/src/interfaces/cli.js doctor --isolation --chromium-sandbox
```

Every required check must say PASS. `--profile production` performs the same checks at start-up and
refuses to start if any required one fails; it does not trust configuration flags, it reads
`/proc/<chromium renderer>/status` for `Seccomp: 2` and `NoNewPrivs: 1`.

## 5. Start in a container (NOT TESTED here)

`deploy/Dockerfile` + `deploy/docker-compose.yml` run as a non-root user with `no-new-privileges`,
`cap_drop: ALL`, a read-only root filesystem, and memory/CPU/pids limits. The artifact key is mounted as a
secret file. Chromium's sandbox inside Docker needs user namespaces, which Docker's default seccomp profile
allows on most current hosts; if `chromium_sandbox_verified` fails inside the container, fix the host rather
than disabling the sandbox. Run `abr doctor --isolation` inside the container before relying on it.

## 6. TLS

Plain HTTP is accepted only on loopback. Two supported layouts:

1. **Reverse proxy** (Caddy example in `deploy/Caddyfile`): ABR listens on 127.0.0.1 with
   `--behind-tls-proxy`; the proxy sets `X-Forwarded-Proto: https`. Requests without that header are
   refused, so a mis-wired proxy fails closed.
2. **Direct TLS**: `--tls-cert cert.pem --tls-key key.pem --host 0.0.0.0`. TLS 1.2+, HSTS sent.

The operator console (`/console`) is served on the same port. Restrict who can reach it at the proxy.

## 7. Network policy

| Flag | Meaning |
|---|---|
| `--max-origin ORIGIN` (repeatable) | Server maximum. Sessions can never reach anything outside it |
| `--allowed-origin ORIGIN` | Default origins for sessions that ask for none |
| `--private-origin ORIGIN` | Operator grant for a private/loopback origin (e.g. a staging app on 10.x). Without it, private ranges and metadata addresses are always denied |
| `--no-operator-grants` | Disable per-task operator grants over the REST API |
| `--dns-server IP` | Resolve through these servers only (answers are still checked) |
| `--max-level LEVEL` | Highest permission level any session may request |
| `--write-guard actions\|strict\|off` | Behavioural write guard. Keep `actions` (default) or `strict`; production profile refuses `off` |

All browser traffic leaves through a per-session authenticated egress proxy that dials only addresses it
has validated. For defence in depth, also restrict egress at the host (the unit has an `IPAddressDeny`
example) so that a bug in ABR cannot reach internal networks.

## 8. Observability connectors

Optional, read-only: `--connectors-config connectors.json`. See [connectors.md](connectors.md) for the
format. Use a database role with `SELECT` only on the tables you name; ABR additionally runs every query
in a read-only transaction with a statement timeout and refuses multi-statement SQL, but the database role
is the boundary that does not depend on ABR being correct.

## 9. Operations

- **Health**: `GET /healthz` (no token). `abr doctor` checks browsers, sandbox and data dir.
- **Logs**: JSON lines on stderr; no tokens, no request bodies. Ship them with your normal collector.
- **Retention**: `--retention-hours` (default 24); ended sessions and their artifacts are deleted at start
  and hourly.
- **Capacity**: measured on 4 vCPU / 16 GB: 8 concurrent sessions used ~3.5 GB of Chromium RSS
  (~440 MB per session) and the server ~230 MB. Size `MemoryMax` at sessions × 500 MB + 512 MB.
  See [test-results.md](test-results.md#performance-measured).
- **Upgrades**: stop the service (sessions are ephemeral and are lost), replace `/opt/abr`, run
  `doctor --isolation`, start.

## 10. Known deployment blockers and limitations

- **Allow-listed test commands under the production profile.** The profile requires the server to run
  without privileges, and commands configured with `run_as` need CAP_SETUID to switch user. The isolation
  probe therefore reports `commands_separate_uid: FAIL` and the production profile refuses to start when
  commands are configured. Workarounds: run without commands in production, or run commands in a separate
  privileged runner service (not implemented). Running commands as the server user would let a command read
  the server's tokens and is not offered.
- Firefox and WebKit are not verified; sessions on them carry a warning and lack the CDP redirect guard.
- systemd and Docker hardening are syntax-checked only in this repository; verify them on your host.
- No multi-host scaling: one process holds all sessions in memory.
