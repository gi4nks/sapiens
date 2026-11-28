/** Backup takes the exclusive session lock before exporting a DB snapshot.
 * Original publication and cleanup hold the shared lock, in this order before
 * per-blob locks. Canonical SQL remains PostgreSQL; these keys are protocol. */
export const DOCUMENT_STORAGE_BARRIER_KEY = 841927618;
export const BLOB_LOCK_HASH_SEED = 841927617;
