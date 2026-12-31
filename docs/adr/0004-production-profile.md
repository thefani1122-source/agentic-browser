# ADR 0004 — Production profile: verify isolation instead of trusting configuration

Status: accepted · Date: 2026-12-12

## Context

Deployment flags such as `--chromium-sandbox` say what the operator intended, not what the kernel
enforces. Running as root, a disabled user-namespace sysctl or a container without the right seccomp
profile silently turns Chromium's sandbox off.

## Decision

`abr doctor --isolation` and `abr serve --profile production` run `src/isolation/probe.ts`, which
**measures** each property and refuses to start the server if a required check fails:

- server is not root;
- a real Chromium renderer reports `Seccomp: 2` and `NoNewPrivs: 1` in `/proc/<pid>/status`;
- test hooks are off; the write guard is on;
- an artifact key file exists outside the data dir and git tree, mode 600;
- allow-listed commands run under a separate uid **that the server can actually switch to**
  (reads `CapEff` for CAP_SETUID/CAP_SETGID);
- TLS or loopback-only.

## Consequences

- Found on this branch: an unprivileged server cannot honour `run_as`, so the production profile and
  allow-listed commands are currently mutually exclusive. This is reported as a FAIL and documented as
  a deployment blocker rather than relaxed. A separate runner service would resolve it (not built).
- systemd/Docker files are provided but were not executed under systemd/Docker in this environment; the
  probe is the check an operator runs on their host.
