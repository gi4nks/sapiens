import { randomBytes } from 'node:crypto';
import { Client } from 'pg';
import { readAdminDatabaseUrl } from './admin-database-url.js';
import { describeConnectorScopes, listConnectorScopeTemplates, parseConnectorScopes, scopesFromConnectorTemplate } from './grant-policy.js';

const [command, ...args] = process.argv.slice(2);
const usage = () => {
  process.stderr.write([
    'usage:',
    '  npm run connector:admin -- list',
    '  npm run connector:admin -- templates',
    '  npm run connector:admin -- preview <scope,scope,...>',
    '  npm run connector:admin -- preview --template <name> <scope>',
    '  npm run connector:admin -- revoke <grant-uuid>',
    '  npm run connector:admin -- rotate <grant-uuid> [--overlap-seconds 0..86400]',
  ].join('\n') + '\n');
  process.exit(2);
};

if (!command || !['list', 'templates', 'preview', 'revoke', 'rotate'].includes(command)) usage();
if (command === 'templates') {
  if (args.length !== 0) usage();
  process.stdout.write(`${JSON.stringify(listConnectorScopeTemplates(), null, 2)}\n`);
  process.exit(0);
}
if (command === 'preview') {
  const scopes = args[0] === '--template' && args.length === 3
    ? scopesFromConnectorTemplate(args[1]!, args[2]!)
    : args.length === 1 ? parseConnectorScopes(args[0]!) : usage();
  process.stdout.write(`${JSON.stringify(describeConnectorScopes(scopes), null, 2)}\n`);
  process.exit(0);
}
if (command === 'list' && args.length !== 0) usage();
if (command === 'revoke' && (args.length !== 1 || !/^[0-9a-f-]{36}$/i.test(args[0]!))) usage();
if (command === 'rotate' && (args.length !== 1 && args.length !== 3)) usage();
if (command === 'rotate' && args.length === 3 && args[1] !== '--overlap-seconds') usage();
if ((command === 'rotate' || command === 'revoke') && !/^[0-9a-f-]{36}$/i.test(args[0]!)) usage();

const overlapSeconds = command === 'rotate' ? Number(args[2] ?? 0) : 0;
if (command === 'rotate' && (!Number.isInteger(overlapSeconds) || overlapSeconds < 0 || overlapSeconds > 86_400)) {
  throw new Error('overlap must be an integer between 0 and 86400 seconds');
}

const database = new Client({ connectionString: readAdminDatabaseUrl(), application_name: 'sapiens-connector-admin' });
await database.connect();
try {
  if (command === 'list') {
    const result = await database.query(
      `SELECT id,client,scopes,created_at,expires_at,revoked_at,last_used_at
       FROM connector_grants ORDER BY client,created_at DESC,id DESC`,
    );
    process.stdout.write(`${JSON.stringify(result.rows, null, 2)}\n`);
  } else if (command === 'revoke') {
    await database.query('BEGIN');
    const result = await database.query<{ id: string; client: string; scopes: string[] }>(
      `UPDATE connector_grants SET revoked_at=now() WHERE id=$1 AND revoked_at IS NULL
       RETURNING id,client,scopes`, [args[0]],
    );
    if (!result.rowCount) throw new Error('grant_not_found_or_already_revoked');
    const row = result.rows[0]!;
    await database.query(`INSERT INTO memory_audit(actor_client,action,target_id,metadata)
      VALUES('connector-admin','connector_revoked',$1,jsonb_build_object('client',$2::text,'scopes',$3::text[]))`, [row.id, row.client, row.scopes]);
    await database.query('COMMIT');
    process.stdout.write(`Revoked grant ${row.id} for ${row.client}.\n`);
  } else if (command === 'rotate') {
    const token = randomBytes(32).toString('base64url');
    await database.query('BEGIN');
    const selected = await database.query<{ id: string; client: string; scopes: string[]; expires_at: Date | null }>(
      `SELECT id,client,scopes,expires_at FROM connector_grants WHERE id=$1 AND revoked_at IS NULL
       AND (expires_at IS NULL OR expires_at>now()) FOR UPDATE`, [args[0]],
    );
    const old = selected.rows[0];
    if (!old) throw new Error('grant_not_found_or_inactive');
    const inserted = await database.query<{ id: string }>(
      `INSERT INTO connector_grants(client,token_hash,scopes,expires_at)
       VALUES($1,digest($2,'sha256'),$3,$4) RETURNING id`, [old.client, token, old.scopes, old.expires_at],
    );
    const newGrantId = inserted.rows[0]!.id;
    if (overlapSeconds === 0) {
      await database.query('UPDATE connector_grants SET revoked_at=now() WHERE id=$1', [old.id]);
    } else {
      await database.query(`UPDATE connector_grants SET expires_at=LEAST(COALESCE(expires_at,$2),$2) WHERE id=$1`,
        [old.id, new Date(Date.now() + overlapSeconds * 1000)]);
    }
    await database.query(`INSERT INTO memory_audit(actor_client,action,target_id,metadata)
      VALUES('connector-admin','connector_rotated',$1,jsonb_build_object('newGrantId',$2::uuid,'overlapSeconds',$3::int,'scopes',$4::text[]))`,
    [old.id, newGrantId, overlapSeconds, old.scopes]);
    await database.query('COMMIT');
    process.stdout.write(`Rotated grant ${old.id} -> ${newGrantId}; overlap ${overlapSeconds}s. New token (showing once): ${token}\n`);
  }
} catch (error) {
  await database.query('ROLLBACK').catch(() => undefined);
  throw error;
} finally {
  await database.end();
}
