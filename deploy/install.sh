#!/usr/bin/env bash
# One-command cloud install.  Usage: ./install.sh folio.example.com admin@example.com 'smtp://user:pass@smtp.host:587'
# Needs: Docker with the compose plugin, DNS A record for the domain pointing here, ports 80/443 open.
set -euo pipefail
cd "$(dirname "$0")"
DOMAIN="${1:?usage: install.sh <domain> <platform-admin-email> [smtp-url]}"; ADMIN="${2:?admin email}"; SMTP="${3:-}"
[ -f .env ] && { echo ".env exists - refusing to overwrite secrets. Remove it only if you are sure (it would orphan the data)."; exit 1; }
r() { openssl rand -base64 48 | tr -d '\n=+/' | cut -c1-48; }
umask 077
cat > .env <<ENV
DOMAIN=$DOMAIN
SMTP_URL=$SMTP
MAIL_FROM=Muhandes Manager <no-reply@$DOMAIN>
POSTGRES_SUPERUSER_PW=$(r)
FOLIO_OWNER_PW=$(r)
FOLIO_APP_PW=$(r)
FOLIO_PLATFORM_PW=$(r)
REDIS_PW=$(r)
JWT_SECRET=$(r)
PASSWORD_PEPPER=$(r)
CSRF_SECRET=$(r)
KEK_BASE64=$(openssl rand -base64 32)
GRANT_PRIVATE_KEY_PEM="$(openssl genpkey -algorithm ed25519 | awk '{printf "%s\\n", $0}')"
ENV
docker compose up -d --build
echo "waiting for the app..."; for i in $(seq 1 60); do docker compose exec -T app node -e "fetch('http://127.0.0.1:3000/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))" 2>/dev/null && break; sleep 3; done
PW="$(r)"
docker compose exec -T -e PLATFORM_ADMIN_EMAIL="$ADMIN" -e PLATFORM_ADMIN_PASSWORD="$PW" app node --import tsx scripts/seed-platform-admin.ts
echo
echo "Platform admin: $ADMIN"; echo "Temporary password (change it): $PW"
echo "Scan the TOTP URI above into an authenticator app NOW - it is shown once."
echo "Open https://$DOMAIN . Back up deploy/.env and the 'pgdata' volume: losing KEK_BASE64 makes encrypted data unreadable."
