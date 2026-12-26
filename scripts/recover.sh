#!/usr/bin/env bash
# Wrapper: full local recovery (restart/reset sessions + doctor + live verify).
set -euo pipefail
DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
for candidate in "${BUN_BIN:-}" "$(command -v bun 2>/dev/null || true)" "$HOME/.bun/bin/bun" "/usr/local/bin/bun"; do
  if [ -n "${candidate:-}" ] && [ -x "$candidate" ]; then exec "$candidate" "$DIR/recover.mjs" "$@"; fi
done
echo "Bun not found; install Bun or set BUN_BIN." >&2
exit 1
