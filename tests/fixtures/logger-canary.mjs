import { buildApp } from '../../src/app.ts';

const canaries = {
  token: 'Bearer F32_AUTH_CANARY_7c92d4',
  url: 'F32_URL_CANARY_a421cc',
  body: 'F32_BODY_CANARY_3bd7e0',
  error: 'F32_ERROR_CANARY_01f8aa',
};
const identity = { client: 'f32-synthetic-client', scopes: ['memory:read:personal'] };
const repository = {
  async authenticate(value) { return value === canaries.token.slice(7) ? identity : null; },
  async search() { throw new Error(`${canaries.error} ${canaries.body}`); },
};

const app = buildApp({ repository });
try {
  const response = await app.inject({ method: 'POST', url: `/v1/memories/search?marker=${canaries.url}`,
    headers: { authorization: canaries.token }, payload: { query: canaries.body } });
  if (response.statusCode !== 500) throw new Error(`unexpected_status_${response.statusCode}`);
} finally {
  await app.close();
}
