import { pathToFileURL } from 'node:url';

export function requireTestDatabase(value = process.env.SAPIENS_TEST_DATABASE_URL) {
  if (!value) throw new Error('SAPIENS_TEST_DATABASE_URL is required; integration tests cannot silently skip.');
  const url = new URL(value);
  if (!['postgres:', 'postgresql:'].includes(url.protocol)
    || url.hostname !== 'db' || (url.port && url.port !== '5432')
    || url.username !== 'sapiens_test' || url.password || url.search
    || !/^\/sapiens_test_[a-f0-9]{12}$/.test(url.pathname)) {
    throw new Error('Refusing non-isolated database: use the dedicated test network, user and generated database name.');
  }
  return value;
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  requireTestDatabase();
  process.stdout.write('Dedicated test database configuration accepted.\n');
}
