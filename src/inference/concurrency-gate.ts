export class InferenceBusyError extends Error {
  constructor() { super('inference_busy'); }
}

/** Bounds active provider calls and the in-memory wait queue. */
export class InferenceConcurrencyGate {
  private active = 0;
  private readonly activeByIdentity = new Map<string, number>();
  private readonly pendingByIdentity = new Map<string, number>();
  private readonly queue: Array<{ identity: string; resolve: () => void }> = [];

  constructor(private readonly concurrency: number, private readonly maxPending: number, private readonly perIdentityConcurrency = 1, private readonly perIdentityPending = 2) {}

  async run<T>(work: () => Promise<T>, identity = 'system'): Promise<T> {
    if (!this.canStart(identity)) {
      if (this.queue.length >= this.maxPending || (this.pendingByIdentity.get(identity) ?? 0) >= this.perIdentityPending) throw new InferenceBusyError();
      this.pendingByIdentity.set(identity, (this.pendingByIdentity.get(identity) ?? 0) + 1);
      await new Promise<void>((resolve) => this.queue.push({ identity, resolve }));
    } else {
      this.reserve(identity);
    }
    try { return await work(); }
    finally {
      this.active--;
      const identityActive = (this.activeByIdentity.get(identity) ?? 1) - 1;
      if (identityActive) this.activeByIdentity.set(identity, identityActive); else this.activeByIdentity.delete(identity);
      this.dispatch();
    }
  }

  private canStart(identity: string): boolean {
    return this.active < this.concurrency && (this.activeByIdentity.get(identity) ?? 0) < this.perIdentityConcurrency;
  }

  private reserve(identity: string): void {
    this.active++;
    this.activeByIdentity.set(identity, (this.activeByIdentity.get(identity) ?? 0) + 1);
  }

  private dispatch(): void {
    while (this.active < this.concurrency) {
      const index = this.queue.findIndex((waiter) => this.canStart(waiter.identity));
      if (index < 0) return;
      const [next] = this.queue.splice(index, 1);
      if (!next) return;
      const pending = (this.pendingByIdentity.get(next.identity) ?? 1) - 1;
      if (pending) this.pendingByIdentity.set(next.identity, pending); else this.pendingByIdentity.delete(next.identity);
      this.reserve(next.identity);
      next.resolve();
    }
  }

  snapshot() { return { active: this.active, pending: this.queue.length, concurrency: this.concurrency, maxPending: this.maxPending,
    activeIdentities: this.activeByIdentity.size, pendingIdentities: this.pendingByIdentity.size }; }
}
