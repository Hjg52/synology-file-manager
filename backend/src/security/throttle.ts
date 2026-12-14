/**
 * In-memory per-account failed-login throttle. Complements the per-IP route
 * rate limit. Its main job is to stop brute force before DSM's own auto-block
 * fires: every login reaches DSM from the container's single address, so a
 * DSM auto-block would lock out *all* users of this app at once.
 *
 * Memory is bounded: entries expire, and the map is capped.
 */
export class LoginThrottle {
  private readonly failures = new Map<string, { count: number; first: number; lockedUntil: number }>();
  private static readonly MAX_KEYS = 10_000;

  constructor(
    private readonly threshold: number,
    private readonly lockMs: number,
    private readonly windowMs: number = lockMs,
    private readonly now: () => number = Date.now,
  ) {}

  private key(account: string): string {
    return account.trim().toLowerCase();
  }

  /** Milliseconds until the account may try again, or 0. */
  retryAfter(account: string): number {
    const e = this.failures.get(this.key(account));
    if (!e) return 0;
    const t = this.now();
    if (e.lockedUntil > t) return e.lockedUntil - t;
    if (t - e.first > this.windowMs && e.lockedUntil <= t) this.failures.delete(this.key(account));
    return 0;
  }

  fail(account: string): void {
    const k = this.key(account);
    const t = this.now();
    let e = this.failures.get(k);
    if (!e || t - e.first > this.windowMs) e = { count: 0, first: t, lockedUntil: 0 };
    e.count += 1;
    if (e.count >= this.threshold) {
      e.lockedUntil = t + this.lockMs;
      e.count = 0;
      e.first = t;
    }
    if (this.failures.size >= LoginThrottle.MAX_KEYS && !this.failures.has(k)) {
      const oldest = this.failures.keys().next().value;
      if (oldest !== undefined) this.failures.delete(oldest);
    }
    this.failures.set(k, e);
  }

  succeed(account: string): void {
    this.failures.delete(this.key(account));
  }
}
