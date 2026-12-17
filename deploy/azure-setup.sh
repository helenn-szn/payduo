#!/usr/bin/env bash
# Sets up PayDuo on a fresh Ubuntu 24.04 server (Azure VM).
# Run from the unzipped project folder:  sudo DOMAIN=<your-azure-dns-name> bash deploy/azure-setup.sh
# Safe to run again: it rebuilds and restarts PayDuo, and keeps keys, passwords and data.
set -euo pipefail

APP_SRC="$(cd "$(dirname "$0")/.." && pwd)"
SRV=/srv/payduo
DOMAIN="${DOMAIN:-}"

echo "==> 1/5 Installing Docker and Caddy"
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get install -y -qq docker.io caddy openssl >/dev/null
systemctl enable --now docker >/dev/null

echo "==> 2/5 Passwords and keys"
mkdir -p "$SRV/data" "$SRV/backups"
if [ ! -f "$SRV/.env" ]; then
  {
    echo "HUB_PASSWORD=$(openssl rand -hex 16)"
    echo "TOLU_PASSWORD=$(openssl rand -hex 16)"
    echo "WALLET_PASSWORD=$(openssl rand -hex 16)"
  } > "$SRV/.env"
  chmod 600 "$SRV/.env"
fi
KEYVAULT_URL="${KEYVAULT_URL:-$(grep -s '^KEYVAULT_URL=' "$SRV/.env" | cut -d= -f2-)}"
if [ -n "$KEYVAULT_URL" ]; then
  echo "    Moving secrets into Azure Key Vault: $KEYVAULT_URL"
  TOKEN="$(curl -fsS -H Metadata:true 'http://169.254.169.254/metadata/identity/oauth2/token?api-version=2018-02-01&resource=https%3A%2F%2Fvault.azure.net' | python3 -c 'import sys,json;print(json.load(sys.stdin)["access_token"])')"
  # A new role can take a few minutes to reach the vault: wait for it.
  for i in $(seq 1 30); do
    code="$(curl -s -o /dev/null -w '%{http_code}' -H "Authorization: Bearer $TOKEN" "$KEYVAULT_URL/secrets/payduo-master-key?api-version=7.4")"
    [ "$code" = "200" ] || [ "$code" = "404" ] && break
    echo "    Waiting for Key Vault access ($code)..."; sleep 15
  done
  put() { # name value: only if the vault doesn't have it yet
    if ! curl -fsS -o /dev/null -H "Authorization: Bearer $TOKEN" "$KEYVAULT_URL/secrets/$1?api-version=7.4"; then
      curl -fsS -o /dev/null -X PUT -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
        -d "{\"value\":\"$2\"}" "$KEYVAULT_URL/secrets/$1?api-version=7.4"
      echo "    saved $1"
    fi
  }
  get() { grep -s "^$1=" "$SRV/.env" | cut -d= -f2-; }
  put payduo-master-key "$(openssl rand -hex 32)"
  [ -n "$(get HUB_PASSWORD)" ] && put hub-password "$(get HUB_PASSWORD)"
  [ -n "$(get TOLU_PASSWORD)" ] && put tolu-password "$(get TOLU_PASSWORD)"
  [ -n "$(get WALLET_PASSWORD)" ] && put wallet-password "$(get WALLET_PASSWORD)"
  # From now on the server keeps no secrets on disk: only where the vault is.
  echo "KEYVAULT_URL=$KEYVAULT_URL" > "$SRV/.env"
  chmod 600 "$SRV/.env"
  echo "    Secrets are in Key Vault; none are left on this server's disk."
fi

# Nightly backup of the (encrypted) data, keeping the last 7 days.
cat > /etc/cron.daily/payduo-backup <<'CRON'
#!/bin/sh
tar czf /srv/payduo/backups/payduo-$(date +%F).tgz -C /srv/payduo data 2>/dev/null
ls -1t /srv/payduo/backups/payduo-*.tgz | tail -n +8 | xargs -r rm -f
CRON
chmod 755 /etc/cron.daily/payduo-backup

echo "==> 3/5 Building PayDuo (downloads the Fiber node; takes a few minutes)"
docker build -q -t payduo "$APP_SRC" >/dev/null

echo "==> 4/5 Starting PayDuo (restarts by itself after crashes and reboots)"
docker rm -f payduo >/dev/null 2>&1 || true
docker run -d --name payduo --restart unless-stopped \
  --env-file "$SRV/.env" \
  -v "$SRV/data:/data" \
  -p 127.0.0.1:3000:3000 \
  -p 127.0.0.1:8248:8248 \
  -e PUBLIC_HOST="$DOMAIN" \
  payduo >/dev/null

echo "==> 5/5 Secure https link"
if [ -n "$DOMAIN" ]; then
  cat > /etc/caddy/Caddyfile <<EOF
$DOMAIN {
  # Browser wallets ("Keep my own keys") reach the PayDuo hub Fiber node over secure websockets:
  # fnn answers websocket upgrades on its P2P port, Caddy adds the TLS.
  @fiberws {
    path /
    header Connection *Upgrade*
    header Upgrade websocket
  }
  handle @fiberws {
    reverse_proxy 127.0.0.1:8248
  }
  handle {
    reverse_proxy 127.0.0.1:3000
  }
}
EOF
else
  cat > /etc/caddy/Caddyfile <<EOF
:80 {
  reverse_proxy 127.0.0.1:3000
}
EOF
fi
systemctl restart caddy

sleep 8
if curl -fsS http://127.0.0.1:3000/api/health >/dev/null; then
  echo
  echo "PayDuo is running."
else
  echo
  echo "PayDuo is still starting. Check with: sudo docker logs payduo"
fi
[ -n "$DOMAIN" ] && echo "Open: https://$DOMAIN" || echo "Open: http://<server IP>"
echo "Make a reviewer account with: sudo docker exec payduo node scripts/add-reviewer.js <username> \"<Full name>\""
