import { readFileSync } from 'node:fs';

export function readAdminDatabaseUrl(env: NodeJS.ProcessEnv = process.env): string {
  const direct = env.SAPIENS_ADMIN_DATABASE_URL?.trim();
  const filePath = env.SAPIENS_ADMIN_DATABASE_URL_FILE?.trim();
  if (direct && filePath) throw new Error('configure_only_one_admin_database_credential_source');
  const url = direct || (filePath ? readFileSync(filePath, 'utf8').trim() : '');
  if (!url) throw new Error('SAPIENS_ADMIN_DATABASE_URL_or_FILE_required');
  if (!/^postgres(?:ql)?:\/\//i.test(url)) throw new Error('invalid_admin_database_url');
  return url;
}
