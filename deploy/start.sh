#!/usr/bin/env bash
# Starts the hub node and Tolu's demo wallet node (keeps them running), then PayDuo.
# Passwords come from Azure Key Vault (KEYVAULT_URL) or the environment: HUB_PASSWORD, TOLU_PASSWORD, WALLET_PASSWORD, PAYDUO_MASTER_KEY.
set -u
mkdir -p ${DATA_DIR:-/data}/home ${DATA_DIR:-/data}/payduo ${DATA_DIR:-/data}/wallets

# One-time backup before the Fiber 0.9 -> 0.10 store migration (fnn migrates its store on first start).
FNN_NOW="${FNN_VERSION:-$(${APP_DIR:-/app}/bin/fnn --version 2>/dev/null | grep -o '[0-9]*\.[0-9]*\.[0-9]*' | head -1)}"
if [ -n "$FNN_NOW" ] && [ ! -f "${DATA_DIR:-/data}/.fnn-$FNN_NOW" ]; then
  B="${DATA_DIR:-/data}/backup-before-fnn-$FNN_NOW-$(date +%Y%m%d%H%M).tgz"
  echo "Backing up Fiber stores before running fnn $FNN_NOW: $B"
  (cd "${DATA_DIR:-/data}" && tar czf "$B" --exclude='*.log' nodes wallets payduo 2>/dev/null)
  touch "${DATA_DIR:-/data}/.fnn-$FNN_NOW"
fi

start_node() { # name rpcPort p2pPort password
  local dir="${DATA_DIR:-/data}/nodes/$1"
  mkdir -p "$dir/ckb"
  if [ ! -f "$dir/ckb/key" ]; then
    node ${APP_DIR:-/app}/scripts/node-key.js > "$dir/ckb/key"   # a brand-new CKB key for this node
    echo "Created a new key for the $1 node."
  fi
  sed -e "s#127.0.0.1:8227#127.0.0.1:$2#" -e "s#tcp/8228#tcp/$3#" ${APP_DIR:-/app}/bin/config/testnet/config.yml > "$dir/config.yml"
  (
    while true; do
      # "y" answers fnn's one-time store migration question (non-breaking, after the backup above).
      printf 'y\n' | FIBER_SECRET_KEY_PASSWORD="$4" RUST_LOG=info ${APP_DIR:-/app}/bin/fnn -c "$dir/config.yml" -d "$dir" >> "$dir/node.log" 2>&1
      echo "The $1 node stopped; restarting in 5 seconds."
      sleep 5
    done
  ) &
}

# On Azure, the node passwords come from Key Vault (KEYVAULT_URL), never from a file.
if [ -n "${KEYVAULT_URL:-}" ]; then
  until VARS="$(node ${APP_DIR:-/app}/scripts/vault-env.js)"; do echo "Waiting for Key Vault..."; sleep 10; done
  eval "$VARS"
fi
: "${HUB_PASSWORD:?Set it with: fly secrets set HUB_PASSWORD=...}"
: "${TOLU_PASSWORD:?Set it with: fly secrets set TOLU_PASSWORD=...}"
start_node hub 8247 8248 "$HUB_PASSWORD"
start_node tolu 8227 8228 "$TOLU_PASSWORD"

# PayDuo restarts too if it ever stops.
cd "${APP_DIR:-/app}"
while true; do
  node server.js
  echo "PayDuo stopped; restarting in 3 seconds."
  sleep 3
done
