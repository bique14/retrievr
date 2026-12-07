/**
 * Fixed-window rate limiter keyed by an arbitrary string (client IP, socket
 * id, ...). Prevents one client from exhausting server memory or hammering
 * the session endpoints (blueprint-1.0.md section 20).
 */
interface Window {
  count: number;
  resetAt: number;
}

export class FixedWindowRateLimiter {
  private readonly windows = new Map<string, Window>();

  constructor(
    private readonly windowMs: number,
    private readonly maxPerWindow: number,
  ) {}

  /** Returns true if the request is allowed, false if the client should be rejected. */
  tryConsume(key: string): boolean {
    const now = Date.now();
    const window = this.windows.get(key);

    if (!window || now >= window.resetAt) {
      this.windows.set(key, { count: 1, resetAt: now + this.windowMs });
      return true;
    }

    if (window.count >= this.maxPerWindow) return false;

    window.count += 1;
    return true;
  }

  /** Drops a key immediately (e.g. when its socket closes). */
  forget(key: string): void {
    this.windows.delete(key);
  }

  /** Periodically drops expired windows so the map does not grow unbounded. */
  sweepExpired(): void {
    const now = Date.now();
    for (const [key, window] of this.windows) {
      if (now >= window.resetAt) this.windows.delete(key);
    }
  }
}
