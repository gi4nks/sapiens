export class OperationalTelemetry {
  private readonly requests = new Map<string, number>();
  private readonly totals = new Map<string, { count: number; sumMs: number; maxMs: number }>();

  request(method: string, route: string, status: number, elapsedMs: number): void {
    const key = `${method} ${route} ${Math.floor(status / 100)}xx`;
    this.requests.set(key, (this.requests.get(key) ?? 0) + 1);
    const item = this.totals.get('http_request_duration_ms') ?? { count: 0, sumMs: 0, maxMs: 0 };
    item.count++; item.sumMs += elapsedMs; item.maxMs = Math.max(item.maxMs, elapsedMs);
    this.totals.set('http_request_duration_ms', item);
  }

  increment(name: 'rate_limited_ip' | 'rate_limited_client' | 'inference_busy' | 'inference_failure'): void {
    this.requests.set(name, (this.requests.get(name) ?? 0) + 1);
  }

  snapshot() {
    return {
      requests: Object.fromEntries([...this.requests.entries()].sort(([a], [b]) => a.localeCompare(b))),
      durations: Object.fromEntries([...this.totals.entries()].map(([name, value]) => [name, {
        count: value.count, averageMs: value.count ? Math.round(value.sumMs / value.count) : 0, maxMs: value.maxMs,
      }])),
    };
  }
}
