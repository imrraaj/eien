#!/usr/bin/env bash
# Sandbox network allowlist. Rules are scoped to one sandbox, so the sandbox
# cannot widen another sandbox's egress (and vice versa).
#
# Git + package registries + runtime download hosts only. No LLM keys or
# credentials inside the sandbox.
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "$0")/../.." && pwd)"
# Backend settings live in .env.sbx so the shell and the bot agree. As for the bot, a
# variable the shell already has wins over the file.
if [[ -f "$ROOT_DIR/.env.sbx" ]]; then
  shell_env="$(export -p)"
  set -a
  . "$ROOT_DIR/.env.sbx"
  set +a
  eval "$shell_env"
fi

SBX_NAME="${SBX_NAME:-agent-1}"

HOSTS=(
  # Git over SSH/HTTPS
  github.com
  ssh.github.com
  "*.githubusercontent.com"
  # Node / Bun
  nodejs.org
  registry.npmjs.org
  npmjs.org
  bun.sh
  # Python
  pypi.org
  files.pythonhosted.org
  python.org
  # Common Linux packages (apt)
  deb.debian.org
  security.debian.org
  archive.ubuntu.com
  security.ubuntu.com
  # Go / Rust toolchains, used by many repos
  proxy.golang.org
  sum.golang.org
  static.rust-lang.org
  crates.io
  index.crates.io
  # Market / crypto price APIs (read-only endpoints)
  api.coingecko.com
  api.binance.com
  api.kraken.com
  api.coinbase.com
  api.coinpaprika.com
  api.cryptocompare.com
  api.bybit.com
  www.okx.com
  query1.finance.yahoo.com
)

# Testing mode: allow all egress. Set SANDBOX_ALLOW_ALL=0 to use the allowlist above.
if [[ "${SANDBOX_ALLOW_ALL:-1}" == "1" ]]; then
  echo "allowing all sandbox egress (testing mode)"
  HOSTS=("**")
else
  # Rules add up: an earlier run that allowed everything would still win.
  if out="$(sbx policy rm network --sandbox "$SBX_NAME" --resource "**" --force 2>&1)"; then
    echo "removed the rule that allowed everything"
  else
    echo "no rule for ** removed: $out"
  fi
fi

for host in "${HOSTS[@]}"; do
  if out="$(sbx policy allow network --sandbox "$SBX_NAME" "$host" 2>&1)"; then
    echo "allow $host"
  else
    echo "not added $host: $out"
  fi
done

echo "Check what applies, global rules included, with: sbx policy ls"
