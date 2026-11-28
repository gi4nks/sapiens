import { describe, expect, it } from 'vitest';
import { memoryCorrectionSchema, memoryProposalSchema } from '../src/memory/types.js';

const valid = {
  content: 'Preferisce risposte concise in italiano.',
  kind: 'preference',
  horizon: 'long',
  scope: 'personal',
  topic: 'communication-style',
  source: { type: 'user_input', client: 'consumer' },
};

describe('memory proposal contract', () => {
  it('accepts an attributed preference in one of the three horizons', () => {
    const result = memoryProposalSchema.parse(valid);
    expect(result.horizon).toBe('long');
    expect(result.confidence).toBe(0.5);
    expect(result.source.client).toBe('consumer');
  });

  it('rejects credentials before persistence', () => {
    const result = memoryProposalSchema.safeParse({ ...valid, content: 'Bearer abcdefghijklmnopqrstuvwxyz123456' });
    expect(result.success).toBe(false);
  });

  it('rejects a high-entropy token without a recognizable provider prefix', () => {
    const result = memoryProposalSchema.safeParse({ ...valid, content: 'Il mio dato è Aa91_kQ7vL2xZp8mN4wT5cR6yU3bH9dJAa91_kQ7vL2xZp8m' });
    expect(result.success).toBe(false);
  });

  it('rejects horizons outside the explicit short/medium/long domain', () => {
    const result = memoryProposalSchema.safeParse({ ...valid, horizon: 'L0' });
    expect(result.success).toBe(false);
  });

  it('rejects unrecognized fields so callers cannot smuggle data through the contract', () => {
    const result = memoryProposalSchema.safeParse({ ...valid, rawConversation: 'private transcript' });
    expect(result.success).toBe(false);
  });

  it('accepts valid temporal windows and rejects validUntil before validFrom', () => {
    const ok = memoryProposalSchema.safeParse({
      ...valid,
      horizon: 'short',
      validFrom: '2026-11-19T10:00:00.000Z',
      validUntil: '2026-11-20T10:00:00.000Z',
    });
    expect(ok.success).toBe(true);

    const inverted = memoryProposalSchema.safeParse({
      ...valid,
      horizon: 'short',
      validFrom: '2026-11-20T10:00:00.000Z',
      validUntil: '2026-11-19T10:00:00.000Z',
    });
    expect(inverted.success).toBe(false);

    expect(memoryCorrectionSchema.safeParse({ validUntil: null }).success).toBe(true);
  });

  it('rejects an already-past validUntil when validFrom would default to now', () => {
    expect(memoryProposalSchema.safeParse({ ...valid, validUntil: '2001-01-01T00:00:00.000Z' }).success).toBe(false);
  });
});
