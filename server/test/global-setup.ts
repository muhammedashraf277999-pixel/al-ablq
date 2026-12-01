import { execSync } from 'node:child_process';
import { migrate } from '../scripts/migrate.js';

// Fresh database per run. Roles are created once by scripts/db-setup.sh.
export default async function () {
  const sh = (c: string) => execSync(c, { stdio: 'pipe' });
  sh(`bash ${import.meta.dirname}/../scripts/db-setup.sh folio_test >/dev/null`);
  sh(`su postgres -c "psql -q -c 'DROP DATABASE IF EXISTS folio_test WITH (FORCE)'"`);
  sh(`su postgres -c "createdb -O folio_owner folio_test"`);
  sh(`su postgres -c "psql -q -d folio_test -c 'CREATE EXTENSION IF NOT EXISTS pgcrypto'"`);
  await migrate('postgres://folio_owner:owner_dev_pw@localhost:5432/folio_test');
}
