import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';
import {
  MemoryPermissionDenied,
  MemoryRevisionConflict,
  type ConnectorIdentity,
} from './memory/types.js';
import { createRouteContext, type AppOptions } from './routes/context.js';
import { systemRoutes } from './routes/system.js';
import { policyRoutes } from './routes/policies.js';
import { memoryRoutes } from './routes/memories.js';
import { documentRoutes } from './routes/documents.js';

export type { AppOptions } from './routes/context.js';

declare module 'fastify' {
  interface FastifyRequest {
    sapiensIdentity: ConnectorIdentity | null;
  }
}

export function buildApp(options: AppOptions): FastifyInstance {
  const changeFeedRetentionDays = options.changeFeedRetentionDays ?? 90;
  if (!Number.isInteger(changeFeedRetentionDays) || changeFeedRetentionDays < 1 || changeFeedRetentionDays > 3650) throw new Error('invalid_change_feed_retention');
  const logger = process.env.NODE_ENV === 'test'
    ? false
    : { redact: { paths: ['req.url', 'req.body', 'req.headers.authorization', 'req.headers.cookie', 'req.headers.idempotency-key', 'req.headers.x-sapiens-metrics-token'], remove: true } };
  const app = Fastify({ logger, bodyLimit: 1024 * 1024, requestTimeout: 120_000, trustProxy: options.trustProxy ?? false });
  app.addContentTypeParser(['application/octet-stream', 'text/markdown', 'application/pdf',
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document', 'application/epub+zip'],
  { parseAs: 'buffer', bodyLimit: 50 * 1024 * 1024 }, (_request, body, done) => done(null, body));
  app.decorateRequest('sapiensIdentity', null);
  const context = createRouteContext(options);
  const { telemetry, clientLimiter, ipLimiter } = context;
  const startedAt = new WeakMap<object, number>();
  app.register(async (instance) => systemRoutes(instance, context));
  app.register(async (instance) => policyRoutes(instance, context));
  app.register(async (instance) => memoryRoutes(instance, context));
  app.register(async (instance) => documentRoutes(instance, context));
  app.setErrorHandler((error, _request, reply) => {
    if (error instanceof MemoryPermissionDenied) return reply.code(403).send({ error: 'confirmed_edit_forbidden' });
    if (error instanceof MemoryRevisionConflict) return reply.code(409).send({ error: 'memory_revision_conflict' });
    if (error instanceof Error && error.message === 'revision_precondition_required') return reply.code(428).send({ error: error.message });
    if (error instanceof Error && error.message === 'invalid_revision_precondition') return reply.code(400).send({ error: error.message });
    if (error instanceof Error && error.message === 'invalid_temporal_window') return reply.code(400).send({ error: error.message });
    const statusCode = error && typeof error === 'object' && 'statusCode' in error && typeof error.statusCode === 'number'
      ? error.statusCode : 500;
    if (statusCode === 400) return reply.code(400).send({ error: 'invalid_request' });
    if (statusCode === 413) return reply.code(413).send({ error: 'payload_too_large' });
    app.log.error({ errorCode: 'internal_error' }, 'request failed');
    return reply.code(500).send({ error: 'internal_error' });
  });

  app.addHook('onRequest', async (request, reply) => {
    startedAt.set(request, Date.now());
    const path = request.url.split('?')[0];
    if (path === '/live' || path === '/ready' || path === '/openapi.json' || path === '/admin' || path === '/admin/jobs' || path === '/metrics') return;
    const ipResult = ipLimiter.take(`ip:${request.ip}`);
    if (!ipResult.allowed) {
      telemetry.increment('rate_limited_ip');
      return reply.header('retry-after', ipResult.retryAfterSeconds).code(429).send({ error: 'rate_limited' });
    }
    const authorization = request.headers.authorization;
    if (!authorization || !authorization.startsWith('Bearer ')) return reply.code(401).send({ error: 'unauthorized' });
    const identity = await options.repository.authenticate(authorization.slice(7));
    if (!identity) return reply.code(401).send({ error: 'unauthorized' });
    const clientResult = clientLimiter.take(`client:${identity.client}`);
    if (!clientResult.allowed) {
      telemetry.increment('rate_limited_client');
      return reply.header('retry-after', clientResult.retryAfterSeconds).code(429).send({ error: 'rate_limited' });
    }
    request.sapiensIdentity = identity;
  });

  app.addHook('onResponse', async (request, reply) => {
    const route = request.routeOptions.url ?? 'unmatched';
    telemetry.request(request.method, route, reply.statusCode, Math.max(0, Date.now() - (startedAt.get(request) ?? Date.now())));
  });

  return app;
}
