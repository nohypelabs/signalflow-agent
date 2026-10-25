#!/usr/bin/env bash
# CI lokal SignalFlow Agent (dashboard).
#
# Tahapan: install deps -> lint -> build produksi.
# Exit code != 0 kalau ada tahap yang gagal.
#
# Pemakaian:
#   pnpm ci                 # install + lint + build
#   pnpm ci --quiet         # ringkas (output lengkap disimpan ke .ci/logs/)
#   SKIP_INSTALL=1 pnpm ci  # lewati install dependency
#
# Bypass pre-push hook: SKIP_CI=1 git push
set -uo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/.." || exit 1

QUIET=0
for arg in "$@"; do
  case "$arg" in
    -q | --quiet) QUIET=1 ;;
    -h | --help) sed -n '2,14p' "$0"; exit 0 ;;
    *)
      echo "Argumen tidak dikenal: $arg" >&2
      exit 2
      ;;
  esac
done

mkdir -p .ci/logs
LOG=".ci/logs/ci-$(date +%Y%m%d-%H%M%S).log"
: >"$LOG"

if [ -t 1 ]; then
  RESET=$'\033[0m'
  DIM=$'\033[2m'
  BOLD=$'\033[1m'
  GREEN=$'\033[32m'
  RED=$'\033[31m'
  CYAN=$'\033[36m'
else
  RESET= DIM= BOLD= GREEN= RED= CYAN=
fi

FAILED=0
START_ALL=$(date +%s)
SUMMARY=()

run_stage() {
  local name=$1
  shift
  local start dur status=0

  echo "${BOLD}▸ ${name}${RESET} ${DIM}($*)${RESET}"
  start=$(date +%s)

  if [ "$QUIET" = "1" ]; then
    "$@" >>"$LOG" 2>&1 || status=$?
  else
    "$@" 2>&1 | tee -a "$LOG"
    status=${PIPESTATUS[0]}
  fi

  dur=$(($(date +%s) - start))
  if [ "$status" -eq 0 ]; then
    echo "${GREEN}✔ ${name} lolos${RESET} ${DIM}${dur}s${RESET}"
  else
    echo "${RED}✖ ${name} gagal (exit ${status})${RESET} ${DIM}${dur}s${RESET}"
    if [ "$QUIET" = "1" ]; then
      echo "${DIM}--- 30 baris terakhir log ---${RESET}"
      tail -n 30 "$LOG"
    fi
    FAILED=1
  fi

  SUMMARY+=("$(printf '  %-10s %-5s %ss' "$name" "$([ "$status" -eq 0 ] && echo OK || echo FAIL)" "$dur")")
  return "$status"
}

echo "${CYAN}${BOLD}SignalFlow Agent — CI lokal${RESET} ${DIM}($(pwd))${RESET}"
echo "${DIM}log: ${LOG}${RESET}"

if [ "${SKIP_INSTALL:-0}" != "1" ]; then
  run_stage "install" pnpm install --frozen-lockfile --prefer-offline || {
    echo ""
    echo "${RED}${BOLD}Install gagal — lint/build dilewati.${RESET}"
    exit 1
  }
fi

run_stage "lint" pnpm lint || true
run_stage "build" pnpm build || true

TOTAL=$(($(date +%s) - START_ALL))

echo ""
echo "${BOLD}Ringkasan${RESET} ${DIM}(total ${TOTAL}s)${RESET}"
for line in "${SUMMARY[@]}"; do
  echo "$line"
done

if [ "$FAILED" -ne 0 ]; then
  echo ""
  echo "${RED}${BOLD}CI lokal GAGAL${RESET} — lihat ${LOG}"
  exit 1
fi

echo ""
echo "${GREEN}${BOLD}CI lokal lolos${RESET} — aman buat di-push/deploy."
