export interface RateLimitResult { allowed: boolean; retryAfterSeconds: number }

/** Fixed-window per-identity guard with bounded in-memory key storage. */
export class FixedWindowLimiter {
  private readonly windows = new Map<string, { startedAt: number; count: number; lastSeen: number }>();

  constructor(private readonly windowMs: number, private readonly maxRequests: number, private readonly maxKeys = 4096) {}

  take(key: string, now = Date.now()): RateLimitResult {
    let window = this.windows.get(key);
    if (!window || now - window.startedAt >= this.windowMs) {
      if (!window && this.windows.size >= this.maxKeys) this.evictLeastRecent();
      window = { startedAt: now, count: 0, lastSeen: now };
      this.windows.set(key, window);
    }
    window.lastSeen = now;
    window.count++;
    const allowed = window.count <= this.maxRequests;
    return { allowed, retryAfterSeconds: allowed ? 0 : Math.max(1, Math.ceil((window.startedAt + this.windowMs - now) / 1000)) };
  }

  private evictLeastRecent(): void {
    let oldestKey: string | undefined;
    let oldest = Number.POSITIVE_INFINITY;
    for (const [key, value] of this.windows) if (value.lastSeen < oldest) { oldest = value.lastSeen; oldestKey = key; }
    if (oldestKey) this.windows.delete(oldestKey);
  }
}
