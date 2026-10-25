#!/usr/bin/env bash
# Pasang (atau lepas) git hook repo ini ke folder .githooks/.
#
#   pnpm ci:hooks            # pasang pre-push hook
#   pnpm ci:hooks --remove   # lepas lagi
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/.." || exit 1

if [ "${1:-}" = "--remove" ]; then
  git config --unset core.hooksPath 2>/dev/null || true
  echo "✔ Hook git dilepas (core.hooksPath dikosongkan)."
  exit 0
fi

git config core.hooksPath .githooks
chmod +x .githooks/pre-push scripts/ci.sh 2>/dev/null || true

echo "✔ Hook git aktif: core.hooksPath=$(git config --get core.hooksPath)"
echo "  Pre-push sekarang menjalankan lint + build otomatis."
echo "  Lewati sekali: SKIP_CI=1 git push"
