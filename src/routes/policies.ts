import type { FastifyInstance } from 'fastify';
import { inferencePolicyWriteSchema, scopeHorizonPolicySchema } from '../memory/types.js';
import { scopeSchema } from '../contracts.js';
import type { RouteContext } from './context.js';

/** Policy routes: memory horizon policies and inference policies per scope. */
export async function policyRoutes(app: FastifyInstance, context: RouteContext): Promise<void> {
  const { requireCapability } = context;

  app.get<{ Params: { scope: string } }>('/v1/memory-policies/:scope', async (request, reply) => {
    if (!scopeSchema.safeParse(request.params.scope).success) return reply.code(400).send({ error: 'validation_failed' });
    if (!request.sapiensIdentity) return reply.code(401).send({ error: 'unauthorized' });
    if (!request.sapiensIdentity.scopes.includes(`memory:approve:${request.params.scope}`)) return reply.code(403).send({ error: 'forbidden_scope' });
    const getHorizonPolicy = requireCapability(reply, 'getHorizonPolicy', 'policy_unavailable');
    if (!getHorizonPolicy) return;
    return reply.send({ scope: request.params.scope, policies: await getHorizonPolicy(request.params.scope) });
  });

  app.get<{ Params: { scope: string } }>('/v1/memory-policies/:scope/preview', async (request, reply) => {
    if (!scopeSchema.safeParse(request.params.scope).success) return reply.code(400).send({ error: 'validation_failed' });
    if (!request.sapiensIdentity) return reply.code(401).send({ error: 'unauthorized' });
    if (!request.sapiensIdentity.scopes.includes(`memory:approve:${request.params.scope}`)) return reply.code(403).send({ error: 'forbidden_scope' });
    const getHorizonPolicy = requireCapability(reply, 'getHorizonPolicy', 'policy_unavailable');
    const previewHorizonPolicy = requireCapability(reply, 'previewHorizonPolicy', 'policy_unavailable');
    if (!getHorizonPolicy || !previewHorizonPolicy) return;
    return reply.send({
      scope: request.params.scope,
      policies: await getHorizonPolicy(request.params.scope),
      existingCandidates: await previewHorizonPolicy(request.params.scope),
      existingRecordsChanged: 0,
      mode: 'new_records_only',
    });
  });

  app.put<{ Params: { scope: string } }>('/v1/memory-policies/:scope', async (request, reply) => {
    if (!scopeSchema.safeParse(request.params.scope).success) return reply.code(400).send({ error: 'validation_failed' });
    if (!request.sapiensIdentity) return reply.code(401).send({ error: 'unauthorized' });
    if (!request.sapiensIdentity.scopes.includes(`memory:approve:${request.params.scope}`)) return reply.code(403).send({ error: 'forbidden_scope' });
    const parsed = scopeHorizonPolicySchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: 'validation_failed', details: parsed.error.issues });
    const setHorizonPolicy = requireCapability(reply, 'setHorizonPolicy', 'policy_unavailable');
    if (!setHorizonPolicy) return;
    await setHorizonPolicy(request.params.scope, parsed.data, request.sapiensIdentity.client);
    return reply.code(200).send({ scope: request.params.scope, policies: parsed.data, appliesTo: 'new_records_only' });
  });

  app.get<{ Params: { scope: string } }>('/v1/inference-policies/:scope', async (request, reply) => {
    if (!scopeSchema.safeParse(request.params.scope).success) return reply.code(400).send({ error: 'validation_failed' });
    if (!request.sapiensIdentity) return reply.code(401).send({ error: 'unauthorized' });
    if (!request.sapiensIdentity.scopes.includes(`memory:approve:${request.params.scope}`)) return reply.code(403).send({ error: 'forbidden_scope' });
    const getInferencePolicy = requireCapability(reply, 'getInferencePolicy', 'policy_unavailable');
    if (!getInferencePolicy) return;
    return reply.send(await getInferencePolicy(request.params.scope));
  });

  app.put<{ Params: { scope: string } }>('/v1/inference-policies/:scope', async (request, reply) => {
    if (!scopeSchema.safeParse(request.params.scope).success) return reply.code(400).send({ error: 'validation_failed' });
    if (!request.sapiensIdentity) return reply.code(401).send({ error: 'unauthorized' });
    if (!request.sapiensIdentity.scopes.includes(`memory:approve:${request.params.scope}`)) return reply.code(403).send({ error: 'forbidden_scope' });
    const parsed = inferencePolicyWriteSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: 'validation_failed' });
    const setInferencePolicy = requireCapability(reply, 'setInferencePolicy', 'policy_unavailable');
    if (!setInferencePolicy) return;
    return reply.send(await setInferencePolicy(request.params.scope, parsed.data.inferenceAllowed, request.sapiensIdentity.client));
  });

}
