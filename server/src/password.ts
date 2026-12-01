import argon2 from 'argon2';

const COMMON = new Set(['password1234', 'qwerty123456', '123456789012', 'welcome12345', 'admin1234567', 'letmein12345']);

export class Passwords {
  private secret: Buffer;
  private dummy?: Promise<string>;
  constructor(pepper: string) { this.secret = Buffer.from(pepper); }

  // Argon2id (OWASP minimum: 19 MiB, t=2, p=1) with a server-side pepper that never reaches the database.
  hash(pw: string) {
    return argon2.hash(pw, { type: argon2.argon2id, memoryCost: 19456, timeCost: 2, parallelism: 1, secret: this.secret });
  }
  verify(hash: string, pw: string) { return argon2.verify(hash, pw, { secret: this.secret }).catch(() => false); }

  /** Burns the same time as a real check so unknown accounts are indistinguishable from wrong passwords. */
  async burn(pw: string) {
    this.dummy ??= this.hash('dummy-password-for-timing');
    await this.verify(await this.dummy, pw);
  }
}

/** Returns a reason code, or null when the password is acceptable. */
export function passwordProblem(pw: string): string | null {
  if (pw.length < 12) return 'PASSWORD_TOO_SHORT';
  if (pw.length > 128) return 'PASSWORD_TOO_LONG';
  const classes = [/[a-z]/, /[A-Z]/, /[0-9]/, /[^A-Za-z0-9]/].filter((r) => r.test(pw)).length;
  if (classes < 3) return 'PASSWORD_TOO_WEAK';
  if (COMMON.has(pw.toLowerCase())) return 'PASSWORD_TOO_COMMON';
  return null;
}
