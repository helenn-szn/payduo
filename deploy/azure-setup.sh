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

echo "==> 2/5 Passwords (made once, kept in $SRV/.env)"
mkdir -p "$SRV/data"
if [ ! -f "$SRV/.env" ]; then
  {
    echo "HUB_PASSWORD=$(openssl rand -hex 16)"
    echo "TOLU_PASSWORD=$(openssl rand -hex 16)"
    echo "WALLET_PASSWORD=$(openssl rand -hex 16)"
    echo "REVIEWER_KEY=$(openssl rand -hex 8)"
  } > "$SRV/.env"
  chmod 600 "$SRV/.env"
fi

echo "==> 3/5 Building PayDuo (downloads the Fiber node; takes a few minutes)"
docker build -q -t payduo "$APP_SRC" >/dev/null

echo "==> 4/5 Starting PayDuo (restarts by itself after crashes and reboots)"
docker rm -f payduo >/dev/null 2>&1 || true
docker run -d --name payduo --restart unless-stopped \
  --env-file "$SRV/.env" \
  -v "$SRV/data:/data" \
  -p 127.0.0.1:3000:3000 \
  payduo >/dev/null

echo "==> 5/5 Secure https link"
if [ -n "$DOMAIN" ]; then
  cat > /etc/caddy/Caddyfile <<EOF
$DOMAIN {
  reverse_proxy 127.0.0.1:3000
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
echo "Reviewer key: $(grep REVIEWER_KEY $SRV/.env | cut -d= -f2)"
