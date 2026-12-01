#!/usr/bin/env bash
# Linux / macOS / WSL.  Needs only Docker.  Builds and starts Muhandes Manager on http://localhost:3000
set -euo pipefail; cd "$(dirname "$0")"
docker run --rm -v "$PWD:/w" -w /w node:22-slim node gen-env.mjs .env.local localhost
docker compose -f docker-compose.local.yml --env-file .env.local up -d --build
echo "waiting for the app..."
for i in $(seq 1 60); do docker compose -f docker-compose.local.yml --env-file .env.local exec -T app node -e "fetch('http://127.0.0.1:3000/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))" 2>/dev/null && break; sleep 3; done
C="docker compose -f docker-compose.local.yml --env-file .env.local"
if ! $C exec -T app node -e "fetch('http://127.0.0.1:3000/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))" 2>/dev/null; then
  echo; echo "=== The app did not become healthy. Send these lines to support: ==="; $C ps -a; $C logs --tail 60 app db; exit 1
fi
if [ ! -f .platform-admin-created ]; then
  PW="$(docker run --rm node:22-slim node -e "console.log(require('crypto').randomBytes(12).toString('base64url')+'Aa1!')")"
  docker compose -f docker-compose.local.yml --env-file .env.local exec -T -e PLATFORM_ADMIN_EMAIL=admin@localhost.test -e PLATFORM_ADMIN_PASSWORD="$PW" app node --import tsx scripts/seed-platform-admin.ts
  touch .platform-admin-created
  echo; echo "Platform admin: admin@localhost.test   password: $PW"; echo "Add the TOTP URI above to an authenticator app now (shown once)."
fi
echo "Open http://localhost:3000   (use Chrome/Edge/Firefox: Safari rejects Secure cookies on http)"
