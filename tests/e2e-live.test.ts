import { describe, expect, it } from 'vitest';

const baseUrl = process.env.SAPIENS_E2E_URL?.replace(/\/+$/, '');
const describeLive = baseUrl ? describe : describe.skip;

describeLive('Sapiens live E2E smoke suite', () => {
  it('GET /live returns 200', async () => {
    const res = await fetch(`${baseUrl}/live`);
    expect(res.status).toBe(200);
  });

  it('GET /ready returns 200', async () => {
    const res = await fetch(`${baseUrl}/ready`);
    expect(res.status).toBe(200);
  });

  it('GET /openapi.json exposes modular route plugins', async () => {
    const res = await fetch(`${baseUrl}/openapi.json`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { openapi?: string; paths?: Record<string, unknown> };
    expect(body.openapi).toBeTruthy();
    const paths = Object.keys(body.paths ?? {});
    expect(paths.some((p) => p.includes('/v1/memories'))).toBe(true);
    expect(paths.some((p) => p.includes('/v1/documents'))).toBe(true);
    expect(paths.some((p) => p.includes('/v1/memory-policies/'))).toBe(true);
    expect(paths.some((p) => p.includes('/v1/inference-policies/'))).toBe(true);
  });

  it('unauthenticated protected routes return 401', async () => {
    for (const path of ['/v1/me', '/v1/stats', '/v1/memories']) {
      const res = await fetch(`${baseUrl}${path}`);
      expect(res.status, `${path} should require auth`).toBe(401);
    }
  });

  it('oversized policy scope never causes 500', async () => {
    const huge = 'a'.repeat(300);
    const res = await fetch(`${baseUrl}/v1/memory-policies/${huge}`);
    expect([400, 401, 404, 414]).toContain(res.status);
  });
});
