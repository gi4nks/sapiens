import { afterAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.js';
import { buildOpenApiDocument } from '../src/openapi.js';
import type { MemoryRepository } from '../src/memory/types.js';

/** Fastify 5 has no public routes array; printRoutes() output is parsed instead.
 * Lines look like `├── /v1/memories/:id (GET, HEAD)` or `└── /v1/x (GET, HEAD)`. */
function registeredV1Paths(app: FastifyInstance): string[] {
  const output = app.printRoutes({ commonPrefix: false });
  const paths: string[] = [];
  for (const line of output.split('\n')) {
    const match = line.match(/[├└]──\s+(\S+)\s*\(([^)]*)\)/);
    if (match?.[1]?.startsWith('/v1/')) paths.push(match[1]);
  }
  return paths;
}

/** Converts Fastify parameter syntax (`/v1/memories/:id`) to OpenAPI syntax (`/v1/memories/{id}`). */
function toOpenApiPath(fastifyPath: string): string {
  return fastifyPath.replace(/:[A-Za-z0-9_]+/g, (param) => `{${param.slice(1)}}`);
}

const apps: FastifyInstance[] = [];

afterAll(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
});

describe('OpenAPI route parity', () => {
  it('documents every /v1 route registered by buildApp()', async () => {
    const app = buildApp({ repository: {} as MemoryRepository });
    apps.push(app);
    await app.ready();

    const documented = new Set(Object.keys((buildOpenApiDocument() as { paths?: Record<string, unknown> }).paths ?? {}));

    const v1Routes = registeredV1Paths(app);
    expect(v1Routes.length, 'expected buildApp() to register /v1 routes').toBeGreaterThan(0);

    const missing = [...new Set(v1Routes.map(toOpenApiPath))]
      .filter((path) => !documented.has(path))
      .sort();

    expect(
      missing,
      `Routes registered in buildApp() but missing from buildOpenApiDocument().paths:\n${missing.join('\n')}`,
    ).toEqual([]);
  });
});
