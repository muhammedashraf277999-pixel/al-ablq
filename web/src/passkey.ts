import { api, get, post } from './api';

/** Passkeys: sign in with the device's own unlock (fingerprint, face, Windows Hello PIN). Nothing secret is typed or sent. */
export const passkeySupported = () => typeof window !== 'undefined' && !!window.PublicKeyCredential && !!navigator.credentials;
const fromB64 = (s: string) => { const b = atob(s.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(s.length / 4) * 4, '=')); return Uint8Array.from(b, (c) => c.charCodeAt(0)).buffer; };
const toB64 = (b: ArrayBuffer) => btoa(String.fromCharCode(...new Uint8Array(b))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

export async function addPasskey(name: string) {
  const { options: o, cid } = await post('/auth/passkey/register/options');
  const cred = (await navigator.credentials.create({ publicKey: { ...o, challenge: fromB64(o.challenge), user: { ...o.user, id: fromB64(o.user.id) },
    excludeCredentials: (o.excludeCredentials ?? []).map((c: any) => ({ ...c, id: fromB64(c.id) })) } })) as PublicKeyCredential | null;
  if (!cred) throw new Error('cancelled');
  const r = cred.response as AuthenticatorAttestationResponse;
  await post('/auth/passkey/register/verify', { cid, name, response: { id: cred.id, rawId: toB64(cred.rawId), type: cred.type, clientExtensionResults: cred.getClientExtensionResults(),
    response: { clientDataJSON: toB64(r.clientDataJSON), attestationObject: toB64(r.attestationObject), transports: r.getTransports?.() ?? [] } } });
}

export async function signInWithPasskey(tenant: string): Promise<{ scope: string }> {
  const { options: o, cid } = await post('/auth/passkey/login/options', { tenant });
  const cred = (await navigator.credentials.get({ publicKey: { ...o, challenge: fromB64(o.challenge), allowCredentials: [] } })) as PublicKeyCredential | null;
  if (!cred) throw new Error('cancelled');
  const r = cred.response as AuthenticatorAssertionResponse;
  return post('/auth/passkey/login/verify', { cid, response: { id: cred.id, rawId: toB64(cred.rawId), type: cred.type, clientExtensionResults: cred.getClientExtensionResults(),
    response: { clientDataJSON: toB64(r.clientDataJSON), authenticatorData: toB64(r.authenticatorData), signature: toB64(r.signature), userHandle: r.userHandle ? toB64(r.userHandle) : undefined } } });
}
export const listPasskeys = () => get<{ passkeys: { id: string; name: string; createdAt: string; lastUsedAt: string | null }[] }>('/auth/passkeys');
export const removePasskey = (id: string) => api('DELETE', `/auth/passkeys/${id}`);
