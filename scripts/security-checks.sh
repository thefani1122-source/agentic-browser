#!/usr/bin/env bash
# Static security checks run in CI. Each check prints PASS/FAIL; any FAIL (or a tool error) fails.
set -uo pipefail
cd "$(dirname "$0")/.."
fail=0
pass() { echo "PASS $1"; }
bad() { echo "FAIL $1"; fail=1; }

# Expect a search to find nothing: grep exit 1 = no match (PASS), 0 = match (FAIL), >1 = error (FAIL).
none() {
  local name=$1; shift
  local out rc
  out=$("$@" 2>&1); rc=$?
  if [ $rc -eq 1 ]; then pass "$name"; elif [ $rc -eq 0 ]; then echo "$out"; bad "$name"; else echo "$out"; bad "$name (search failed: exit $rc)"; fi
}

# 1. Known-vulnerable production dependencies (high or critical).
if npm audit --omit=dev --audit-level=high >/tmp/abr-audit.txt 2>&1; then pass "npm audit (production dependencies, high+)"; else cat /tmp/abr-audit.txt; bad "npm audit (production dependencies, high+)"; fi

# 2. No committed secrets: private keys, cloud keys, GitHub/npm/Slack tokens.
none "no committed secrets" git grep -nIE \
  -e '-----BEGIN [A-Z ]*PRIVATE KEY-----' -e 'AKIA[0-9A-Z]{16}' -e 'gh[pousr]_[A-Za-z0-9]{36,}' \
  -e 'github_pat_[A-Za-z0-9_]{40,}' -e 'npm_[A-Za-z0-9]{36}' -e 'xox[abpr]-[A-Za-z0-9-]{10,}' \
  -- . ':!scripts/security-checks.sh'
if git ls-files | grep -qE '(^|/)(tokens\.json|[^/]*\.pem|[^/]*\.key|\.env(\.[^/]*)?)$'; then git ls-files | grep -E '(^|/)(tokens\.json|[^/]*\.pem|[^/]*\.key|\.env(\.[^/]*)?)$'; bad "no committed token or key files"; else pass "no committed token or key files"; fi

# 3. Strict TypeScript stays on.
if grep -q '"strict": true' tsconfig.json; then pass "tsconfig strict"; else bad "tsconfig strict"; fi

# 4. Deployment files never disable the Chromium sandbox (outside comments) and run unprivileged.
none "deploy files keep the Chromium sandbox" grep -rnE '^[^#]*(--no-sandbox|chromiumSandbox: *false)' deploy/
if grep -q '^User=abr' deploy/abr.service && grep -q '^USER abr' deploy/Dockerfile; then pass "deploy files run as an unprivileged user"; else bad "deploy files run as an unprivileged user"; fi

# 5. Test hooks are never switched on by shipped code or deployment files.
none "test hooks not switched on in src/" grep -rnE "process\.env\.ABR_(ENABLE_TEST_HOOKS|TEST_DISABLE_BROWSER_GUARDS) *=[^=]" src
none "test hooks not set in deploy/" grep -rnE "^[^#]*ABR_(ENABLE_TEST_HOOKS|TEST_DISABLE_BROWSER_GUARDS)" deploy

# 6. No raw CDP passthrough: sessions are created only by the allow-listed adapter.
none "CDP sessions only through the allow-listed adapter" grep -rln 'newCDPSession' src --exclude=adapter.ts

exit $fail
