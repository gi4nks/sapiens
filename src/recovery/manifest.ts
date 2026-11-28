import { z } from 'zod';

const sha256 = z.string().regex(/^[a-f0-9]{64}$/);
export const recoveryManifestSchema = z.object({
  format: z.literal('sapiens-recovery-v1'),
  createdAt: z.string().datetime(),
  snapshotId: z.string().regex(/^[a-fA-F0-9]+-[a-fA-F0-9]+-[0-9]+$/),
  serverVersion: z.string(),
  migrations: z.array(z.object({ name: z.string(), appliedAt: z.string().datetime() }).strict()),
  extensions: z.array(z.object({ name: z.string(), version: z.string() }).strict()),
  tableCounts: z.record(z.string(), z.string().regex(/^(0|[1-9][0-9]*)$/)),
  tableHashes: z.record(z.string(), sha256),
  originals: z.array(z.object({
    documentId: z.string().uuid(), scope: z.string(), blobKey: z.string(),
    contentSha256: sha256, archivePath: z.string().regex(/^originals\/[a-f0-9]{64}$/),
    bytes: z.number().int().nonnegative(),
  }).strict()),
}).strict();
export type RecoveryManifest = z.infer<typeof recoveryManifestSchema>;

export const recoveryBundleSchema = z.object({
  format: z.literal('sapiens-recovery-bundle-v1'),
  manifestSha256: sha256,
  encryptedDumpSha256: sha256,
}).strict();
