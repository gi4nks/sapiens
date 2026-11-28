import { randomBytes } from 'node:crypto';
import { Client } from 'pg';
import { readAdminDatabaseUrl } from './admin-database-url.js';
import { describeConnectorScopes, parseConnectorScopes } from './grant-policy.js';

const args = process.argv.slice(2);
const [clientName, scopesArg, ...options] = args;
if (!clientName || !scopesArg || options.length > 1 || options.some((value) => !value.startsWith('--expires-at='))) {
  process.stderr.write('usage: npm run connector:create -- <client> <scope,scope,...> [--expires-at=ISO-8601]\n');
  process.exit(2);
}
if (!/^[a-z0-9][a-z0-9._-]{0,79}$/i.test(clientName)) throw new Error('invalid client name');
const scopes = parseConnectorScopes(scopesArg);
const expiresAtArg = options.find((value) => value.startsWith('--expires-at='))?.slice('--expires-at='.length);
const expiresAt = expiresAtArg ? new Date(expiresAtArg) : null;
if (expiresAt && (!Number.isFinite(expiresAt.valueOf()) || expiresAt.valueOf() <= Date.now())) throw new Error('invalid connector expiry');

const token = randomBytes(32).toString('base64url');
const db = new Client({ connectionString: readAdminDatabaseUrl(), application_name: 'sapiens-grant-connector' });
await db.connect();
try {
  await db.query(
    `INSERT INTO connector_grants (client, token_hash, scopes, expires_at) VALUES ($1, digest($2, 'sha256'), $3, $4)`,
    [clientName, token, scopes, expiresAt],
  );
} finally {
  await db.end();
}
process.stdout.write(`Connector: ${clientName}\nScopes:\n${describeConnectorScopes(scopes).map((item) => `- ${item.scope}: ${item.description}`).join('\n')}\nExpires at: ${expiresAt?.toISOString() ?? 'never'}\nToken (showing once): ${token}\n`);
