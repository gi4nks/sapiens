import { createHash, timingSafeEqual } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { buildAdminHtml } from '../admin-ui.js';
import { buildJobConsoleHtml } from '../job-console-ui.js';
import { exportSchema, idSchema } from '../contracts.js';
import { buildOpenApiDocument } from '../openapi.js';
import type { RouteContext } from './context.js';

/** System and identity routes: health, OpenAPI, admin UIs, metrics,
 * session info, operation ledger lookup, stats, and export. */
export async function systemRoutes(app: FastifyInstance, context: RouteContext): Promise<void> {
  const { options, telemetry, inferenceGate } = context;

  app.get('/live', async () => ({ status: 'ok' }));
  app.get('/ready', async (_request, reply) => {
    const ready = await (options.ready?.() ?? Promise.resolve(true));
    return reply.code(ready ? 200 : 503).send({ status: ready ? 'ready' : 'unavailable' });
  });
  app.get('/openapi.json', async () => buildOpenApiDocument());
  app.get('/admin', async (_request, reply) => reply.type('text/html; charset=utf-8').send(buildAdminHtml()));
  app.get('/admin/jobs', async (_request, reply) => reply.type('text/html; charset=utf-8').send(buildJobConsoleHtml()));
  app.get('/metrics', async (request, reply) => {
    const received = request.headers['x-sapiens-metrics-token'];
    if (!options.metricsToken || typeof received !== 'string'
      || !timingSafeEqual(createHash('sha256').update(received).digest(), createHash('sha256').update(options.metricsToken).digest())) {
      return reply.code(404).send({ error: 'not_found' });
    }
    return reply.send({ ...telemetry.snapshot(), inference: inferenceGate.snapshot(), uptimeSeconds: Math.floor(process.uptime()) });
  });

  app.get('/v1/me', async (request, reply) => {
    if (!request.sapiensIdentity) return reply.code(401).send({ error: 'unauthorized' });
    return reply.send({ client: request.sapiensIdentity.client, scopes: request.sapiensIdentity.scopes });
  });

  app.get<{ Params: { id: string } }>('/v1/operations/:id', async (request, reply) => {
    if (!request.sapiensIdentity) return reply.code(401).send({ error: 'unauthorized' });
    const id = idSchema.safeParse(request.params.id);
    if (!id.success) return reply.code(400).send({ error: 'validation_failed' });
    if (!options.repository.getClientOperation) return reply.code(503).send({ error: 'operation_ledger_unavailable' });
    const operation = await options.repository.getClientOperation(id.data, request.sapiensIdentity.client);
    if (!operation) return reply.code(404).send({ error: 'not_found' });
    const scope = operation.scope;
    if (!request.sapiensIdentity.scopes.some((grant) => ['memory:read:', 'memory:write:', 'memory:infer:', 'memory:approve:'].some((prefix) => grant === `${prefix}${scope}`))) {
      return reply.code(404).send({ error: 'not_found' });
    }
    return reply.send({ id: operation.id, operation: operation.operation, scope, status: operation.status,
      result: operation.result, createdAt: operation.createdAt, updatedAt: operation.updatedAt, expiresAt: operation.expiresAt });
  });

  app.get('/v1/stats', async (request, reply) => {
    if (!request.sapiensIdentity) return reply.code(401).send({ error: 'unauthorized' });
    const allowedScopes = request.sapiensIdentity.scopes.filter((scope) => scope.startsWith('memory:read:')).map((scope) => scope.slice('memory:read:'.length));
    if (allowedScopes.length === 0) return reply.code(403).send({ error: 'forbidden_scope' });
    return reply.send(await options.repository.stats(allowedScopes));
  });

  app.get('/v1/export', async (request, reply) => {
    if (!request.sapiensIdentity) return reply.code(401).send({ error: 'unauthorized' });
    const parsed = exportSchema.safeParse(request.query);
    if (!parsed.success) return reply.code(400).send({ error: 'validation_failed' });
    if (!request.sapiensIdentity.scopes.includes(`memory:export:${parsed.data.scope}`)) return reply.code(403).send({ error: 'forbidden_scope' });
    return reply.send({ exportedAt: new Date().toISOString(), scope: parsed.data.scope, items: await options.repository.export([parsed.data.scope]) });
  });
}
