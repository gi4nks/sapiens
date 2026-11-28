#!/usr/bin/env node
import { writeFile } from 'node:fs/promises';
import { SapiensClient } from './client.js';

function argument(name: string): string | undefined {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

const output = argument('--output');
if (!output || process.argv.length !== 4) {
  process.stderr.write('usage: npm run deletions:export -- --output <new-private-file.json>\n');
  process.exitCode = 64;
} else {
  const baseUrl = process.env.SAPIENS_URL;
  const token = process.env.SAPIENS_TOKEN;
  if (!baseUrl || !token) {
    process.stderr.write('SAPIENS_URL and SAPIENS_TOKEN are required.\n');
    process.exitCode = 78;
  } else {
    try {
      const client = new SapiensClient({ baseUrl, token });
      const entries: Array<{ targetKind: 'memory' | 'document'; targetId: string; scope: string; deletedAt: string }> = [];
      let after = '';
      for (;;) {
        const page = await client.listDeletionEvents(after, 100);
        entries.push(...page.items.map(({ targetKind, targetId, scope, requestedAt }) => ({ targetKind, targetId, scope, deletedAt: requestedAt })));
        if (page.nextCursor === after || page.items.length < 100) break;
        after = page.nextCursor;
      }
      await writeFile(output, `${JSON.stringify({ format: 'sapiens-deletion-overlay-v1', exportedAt: new Date().toISOString(), entries }, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
      process.stdout.write(`Exported ${entries.length} content-free deletion records. Protect or encrypt ${output} separately from the recovery archive.\n`);
    } catch (error) {
      const code = error && typeof error === 'object' && 'code' in error ? String(error.code) : 'export_failed';
      process.stderr.write(`Deletion overlay export failed (${code}).\n`);
      process.exitCode = 1;
    }
  }
}
