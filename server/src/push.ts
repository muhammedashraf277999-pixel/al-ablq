// Firebase Cloud Messaging (HTTP v1) sender. Off unless FCM_PROJECT_ID / FCM_CLIENT_EMAIL / FCM_PRIVATE_KEY are set; then every in-app notification also reaches the user's phones.
// The push carries only the title and a link: details stay on the server until the signed-in app asks for them.
import { SignJWT, importPKCS8 } from 'jose';
import { open } from './secretbox.js';
import { sql } from 'kysely';
import type { Config } from './config.js';
import type { Database } from './db.js';
import type { Note } from './notify.js';

export interface FcmCreds { projectId: string; clientEmail: string; privateKey: string }

export class Push {
  creds: FcmCreds | null; source: 'studio' | 'env' | 'none' = 'none'; fetchFn: typeof fetch; private tok?: { v: string; exp: number }; private env: FcmCreds | null; private at = 0; private last: FcmCreds | null = null; private kek: string; private ns: string;
  constructor(cfg: Config, private db: Database, fetchFn: typeof fetch = fetch) {
    this.kek = cfg.KEK_BASE64; this.ns = cfg.INTEGRATIONS_NS;
    this.fetchFn = fetchFn;
    this.env = this.creds = cfg.FCM_PROJECT_ID && cfg.FCM_CLIENT_EMAIL && cfg.FCM_PRIVATE_KEY ? { projectId: cfg.FCM_PROJECT_ID, clientEmail: cfg.FCM_CLIENT_EMAIL, privateKey: cfg.FCM_PRIVATE_KEY.replace(/\\n/g, '\n') } : null;
    this.source = this.env ? 'env' : 'none'; this.last = this.creds;
  }
  get enabled() { return !!this.creds; }
  /** Firebase credentials saved in Studio (Developer > Integrations) win over the environment; checked at most every 10 s. */
  async refresh(force = false) {
    if (this.creds !== this.last) return;   // set by hand (tests): leave it alone
    if (!force && Date.now() - this.at < 10_000) return; this.at = Date.now();
    try {
      const r = (await sql<any>`select config, secret_enc from integrations where key = ${'push' + this.ns}`.execute(this.db.platform)).rows[0];
      if (r?.secret_enc && r.config?.projectId) { this.creds = { projectId: r.config.projectId, clientEmail: r.config.clientEmail, privateKey: open(this.kek, 'push', r.secret_enc) }; this.source = 'studio'; }
      else { this.creds = this.env; this.source = this.env ? 'env' : 'none'; }
      this.last = this.creds; this.tok = undefined;
    } catch { /* keep what we had: a database hiccup must not turn push off */ }
  }

  private async accessToken(c: FcmCreds): Promise<string> {
    if (this.tok && this.tok.exp > Date.now() + 60_000) return this.tok.v;
    const jwt = await new SignJWT({ scope: 'https://www.googleapis.com/auth/firebase.messaging' }).setProtectedHeader({ alg: 'RS256' }).setIssuer(c.clientEmail).setSubject(c.clientEmail)
      .setAudience('https://oauth2.googleapis.com/token').setIssuedAt().setExpirationTime('55m').sign(await importPKCS8(c.privateKey, 'RS256'));
    const r = await this.fetchFn('https://oauth2.googleapis.com/token', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: jwt }) });
    if (!r.ok) throw new Error('FCM_AUTH_FAILED'); const j: any = await r.json(); this.tok = { v: j.access_token, exp: Date.now() + (Number(j.expires_in) || 3000) * 1000 }; return this.tok.v;
  }

  async send(tenantId: string, userIds: string[], n: Note): Promise<number> {
    await this.refresh(); const c = this.creds; if (!c || userIds.length === 0) return 0;
    const tokens = await this.db.withTenant(tenantId, async ({ trx }) => (await sql<any>`select id, token from push_tokens where user_id = any(${userIds}::uuid[])`.execute(trx)).rows as { id: string; token: string }[]);
    if (!tokens.length) return 0; const access = await this.accessToken(c); let sent = 0; const dead: string[] = [];
    for (const t of tokens) {
      const r = await this.fetchFn(`https://fcm.googleapis.com/v1/projects/${c.projectId}/messages:send`, { method: 'POST', headers: { authorization: `Bearer ${access}`, 'content-type': 'application/json' },
        body: JSON.stringify({ message: { token: t.token, notification: { title: n.title.slice(0, 120) }, data: { kind: n.kind, ...(n.link ? { link: n.link } : {}) }, android: { priority: 'HIGH' } } }) });
      if (r.ok) sent++; else if (r.status === 404 || r.status === 400) dead.push(t.id); // token no longer valid on Google's side
    }
    if (dead.length) await this.db.withTenant(tenantId, ({ trx }) => sql`delete from push_tokens where id = any(${dead}::uuid[])`.execute(trx));
    return sent;
  }
}
