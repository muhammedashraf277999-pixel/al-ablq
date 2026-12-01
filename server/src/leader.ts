// Exactly one process runs the background jobs (mail, reminders, alerts, announcements, clean-up). The lock lives in Redis with a short lifetime that the leader keeps renewing,
// so it works across several containers and servers, and when the leader dies or is stopped another process takes over within one lifetime.
import { randomUUID } from 'node:crypto';
import type { Redis } from 'ioredis';

const RENEW = `if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('pexpire', KEYS[1], ARGV[2]) else return 0 end`;
const RELEASE = `if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end`;

export class Leader {
  readonly id = randomUUID(); is = false; private timer?: NodeJS.Timeout;
  constructor(private redis: Redis, private key = 'leader:jobs', private ttlMs = 20_000, private onChange: (leader: boolean) => void = () => {}) {}
  /** One election round: renew if we hold the lock, otherwise try to take it. Returns whether this process is the leader now. */
  async tick(): Promise<boolean> {
    let now = false;
    try {
      if (this.is) now = (await this.redis.eval(RENEW, 1, this.key, this.id, String(this.ttlMs))) === 1;
      if (!now) now = (await this.redis.set(this.key, this.id, 'PX', this.ttlMs, 'NX')) === 'OK';
    } catch { now = false; }   // Redis unreachable: step down (two leaders are worse than none for a few seconds)
    if (now !== this.is) { this.is = now; this.onChange(now); }
    return now;
  }
  start() { void this.tick(); this.timer = setInterval(() => void this.tick(), Math.max(1000, this.ttlMs / 3)); this.timer.unref(); }
  async stop() { clearInterval(this.timer); if (this.is) { this.is = false; this.onChange(false); await this.redis.eval(RELEASE, 1, this.key, this.id).catch(() => {}); } }
}
