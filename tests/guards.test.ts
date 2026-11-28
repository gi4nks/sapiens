import { describe, expect, it, vi } from 'vitest';
import { InferenceBusyError, InferenceConcurrencyGate } from '../src/inference/concurrency-gate.js';
import { FixedWindowLimiter } from '../src/request-limiter.js';

describe('request and inference guards', () => {
  it('bounds per-identity windows and expires them deterministically', () => {
    const limiter = new FixedWindowLimiter(1_000, 2, 2);
    expect(limiter.take('client-a', 0).allowed).toBe(true);
    expect(limiter.take('client-a', 10).allowed).toBe(true);
    expect(limiter.take('client-a', 20)).toMatchObject({ allowed: false, retryAfterSeconds: 1 });
    expect(limiter.take('client-a', 1_000)).toMatchObject({ allowed: true });
  });

  it('caps concurrent inference and rejects excess queued work without growing the queue', async () => {
    const gate = new InferenceConcurrencyGate(1, 0);
    let release!: () => void;
    const held = gate.run(() => new Promise<void>((resolve) => { release = resolve; }));
    await Promise.resolve();
    await expect(gate.run(async () => {})).rejects.toBeInstanceOf(InferenceBusyError);
    expect(gate.snapshot()).toMatchObject({ active: 1, pending: 0 });
    release();
    await held;
    expect(gate.snapshot()).toMatchObject({ active: 0, pending: 0 });
  });

  it('gives other clients an inference slot when one client has pending work', async () => {
    const gate = new InferenceConcurrencyGate(2, 4, 1, 2);
    let releaseNoisy!: () => void;
    let releaseOther!: () => void;
    const noisy = gate.run(() => new Promise<void>((resolve) => { releaseNoisy = resolve; }), 'noisy-client');
    const noisyQueued = gate.run(async () => {}, 'noisy-client');
    const other = gate.run(() => new Promise<void>((resolve) => { releaseOther = resolve; }), 'other-client');
    expect(gate.snapshot()).toMatchObject({ active: 2, pending: 1, activeIdentities: 2 });
    releaseNoisy();
    await noisy;
    await noisyQueued;
    releaseOther();
    await other;
    expect(gate.snapshot()).toMatchObject({ active: 0, pending: 0 });
  });
});
