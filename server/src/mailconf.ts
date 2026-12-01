// Where mail goes out: the provider saved in Studio (Developer > Integrations) wins over the SMTP_URL environment variable. The password is only ever read here, on the server.
import { sql } from 'kysely';
import type { Deps } from './deps.js';
import { open } from './secretbox.js';

export interface MailProvider { host: string; port: number; secure: boolean; user: string; from: string }
type Conf = { source: 'db' | 'env' | 'none'; options?: any; from: string; provider?: MailProvider };
const caches = new WeakMap<object, { at: number; gen: number; v: Conf }>();   // one per application instance: two apps in one process must never share a cached answer
let gen = 0; export const forgetMailConfig = () => { gen++; };

export async function mailConfig(d: Deps) {
  const hit = caches.get(d); if (hit && hit.gen === gen && Date.now() - hit.at < 10_000) return hit.v;
  const row = (await sql<any>`select config, secret_enc from integrations where key = ${'mail' + d.cfg.INTEGRATIONS_NS}`.execute(d.db.platform)).rows[0];
  let v: Conf;
  if (row?.config?.host) {
    const c = row.config as MailProvider; const pass = row.secret_enc ? open(d.cfg.KEK_BASE64, 'mail', row.secret_enc) : '';
    v = { source: 'db', from: c.from, provider: c, options: { host: c.host, port: c.port, secure: c.secure, requireTLS: !c.secure && d.cfg.NODE_ENV === 'production', auth: c.user ? { user: c.user, pass } : undefined, connectionTimeout: 10_000, socketTimeout: 15_000 } };
  } else if (d.cfg.SMTP_URL) {
    const u = new URL(d.cfg.SMTP_URL); if (d.cfg.NODE_ENV === 'production') u.searchParams.set('requireTLS', 'true'); u.searchParams.set('connectionTimeout', '10000'); u.searchParams.set('socketTimeout', '15000');
    v = { source: 'env', from: d.cfg.MAIL_FROM, options: u.toString() };
  } else v = { source: 'none', from: d.cfg.MAIL_FROM };
  caches.set(d, { at: Date.now(), gen, v }); return v;
}
