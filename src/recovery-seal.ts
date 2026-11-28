import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { recoveryBundleSchema, recoveryManifestSchema } from './recovery/manifest.js';

const [stage, ...extra] = process.argv.slice(2);
if (!stage || extra.length || !/^\/tmp\/sapiens-recovery-[A-Za-z0-9]+$/.test(stage)) throw new Error('invalid_recovery_stage');
const bytes = await readFile(join(stage, 'manifest.json'));
recoveryManifestSchema.parse(JSON.parse(bytes.toString('utf8')));
const hash = createHash('sha256');
for await (const chunk of createReadStream(join(stage, 'db.dump.gpg'))) hash.update(chunk);
const bundle = recoveryBundleSchema.parse({ format: 'sapiens-recovery-bundle-v1',
  manifestSha256: createHash('sha256').update(bytes).digest('hex'), encryptedDumpSha256: hash.digest('hex') });
await writeFile(join(stage, 'bundle.json'), JSON.stringify(bundle, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
