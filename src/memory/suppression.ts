import { createHmac } from 'node:crypto';

export type SuppressionKind = 'content' | 'topic' | 'source';

export function normalizeSuppressionTarget(kind: SuppressionKind, value: string): string {
  const normalized = value.normalize('NFKC').replace(/\s+/g, ' ').trim().toLowerCase();
  if (!normalized || normalized.length > 4000) throw new Error('invalid_suppression_target');
  if (kind === 'topic' && normalized.length > 120) throw new Error('invalid_suppression_target');
  if (kind === 'source' && normalized.length > 500) throw new Error('invalid_suppression_target');
  return normalized;
}

export function suppressionDigest(key: string, kind: SuppressionKind, value: string): string {
  if (key.length < 32) throw new Error('suppression_key_unavailable');
  const target = normalizeSuppressionTarget(kind, value);
  return createHmac('sha256', key).update(`sapiens-suppression-v1\0${kind}\0${target}`).digest('hex');
}

export class MemoryProposalSuppressed extends Error {
  constructor(readonly kind: SuppressionKind) { super(`proposal_suppressed_${kind}`); }
}
