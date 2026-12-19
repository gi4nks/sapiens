import { z } from 'zod';
import {
  containsCredential,
  memoryHorizonSchema,
  memoryKindSchema,
  memoryStatusSchema,
} from './memory/types.js';

export const listMemoriesQuerySchema = z.object({
  scope: z.string().trim().min(1).max(240).optional(),
  status: memoryStatusSchema.optional(),
  horizon: memoryHorizonSchema.optional(),
  kind: memoryKindSchema.optional(),
  topic: z.string().trim().min(1).max(120).optional(),
  q: z.string().trim().min(1).max(200).optional(),
  review: z.enum(['overdue','upcoming']).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(25),
  offset: z.coerce.number().int().min(0).default(0),
}).strict();

export const searchSchema = z.object({
  query: z.string().trim().min(1).max(500).refine((value) => !containsCredential(value), 'query appears to contain a credential'),
  scope: z.string().trim().min(1).max(240).optional(),
  mode: z.enum(['query', 'recent']).default('query'),
  fallback: z.enum(['none', 'recent']).default('none'),
  limit: z.number().int().min(1).max(50).default(10),
}).strict();

export const contextSchema = z.object({
  query: z.string().trim().min(1).max(500).refine((value) => !containsCredential(value), 'query appears to contain a credential'),
  scope: z.string().trim().min(1).max(240),
  purpose: z.string().trim().min(1).max(240),
  fallback: z.enum(['none', 'recent']).default('none'),
  limit: z.number().int().min(1).max(5).default(5),
  tokenBudget: z.number().int().min(128).max(8000).default(2000),
  includeDocuments: z.boolean().default(false),
  documentLimit: z.number().int().min(1).max(10).default(3),
  includeCanonical: z.boolean().default(true),
}).strict();
export const canonicalFactsQuerySchema = z.object({
  scope: z.string().trim().min(1).max(240).default('personal'),
  keys: z.string().trim().min(1).max(2000).optional(),
  alwaysIncludeOnly: z.coerce.boolean().optional(),
}).strict();
export const knowledgePackResolveSchema = z.object({
  query: z.string().trim().min(1).max(500).refine((value) => !containsCredential(value), 'query appears to contain a credential'),
  purpose: z.string().trim().min(1).max(240),
}).strict();

export const exportSchema = z.object({
  scope: z.string().trim().min(1).max(240),
}).strict();

export const idSchema = z.string().uuid();

export const extractionRequestSchema = z.object({
  selectionConfirmed: z.literal(true),
  text: z.string().trim().min(8).max(6000).refine((text) => !containsCredential(text), 'text appears to contain a credential'),
  scope: z.string().trim().min(1).max(240).default('personal'),
  source: z.object({
    type: z.enum(['conversation', 'document', 'user_input', 'import']),
    reference: z.string().trim().max(500).refine((value) => !containsCredential(value), 'reference appears to contain a credential').optional(),
    capturedAt: z.string().datetime().optional(),
  }).strict(),
}).strict();

export const capturePreviewRequestSchema = z.object({
  selectionConfirmed: z.literal(true),
  selectedText: z.string().trim().min(8).max(6000).refine((text) => !containsCredential(text), 'selectedText appears to contain a credential'),
  scope: z.string().trim().min(1).max(240),
  source: extractionRequestSchema.shape.source,
}).strict();
export const memorySuppressionListQuerySchema = z.object({ scope: z.string().trim().min(1).max(240) }).strict();

export const feedbackListQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(50),
}).strict();

export const documentCreateSchema = z.object({
  title: z.string().trim().min(1).max(300),
  mimeType: z.enum(['text/plain', 'text/markdown', 'application/json']).default('text/plain'),
  content: z.string().min(1).max(500_000).refine((text) => !containsCredential(text), 'document appears to contain a credential'),
  scope: z.string().trim().min(1).max(240).default('personal'),
}).strict();

export const documentUploadQuerySchema = z.object({
  title: z.string().trim().min(1).max(300),
  scope: z.string().trim().min(1).max(240).default('personal'),
}).strict();

export const documentListQuerySchema = z.object({
  scope: z.string().trim().min(1).max(240).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
  cursor: z.string().min(1).max(512).optional(),
}).strict();
export const documentJobActionSchema = z.object({ expectedGeneration: z.number().int().min(1).max(2_147_483_647) }).strict();
export const deletionEventQuerySchema = z.object({
  after: z.string().max(512).regex(/^(?:[A-Za-z0-9_-]+)?$/).default(''),
  limit: z.coerce.number().int().min(1).max(100).default(100),
}).strict();
export const changeFeedQuerySchema = z.object({
  scope: z.string().trim().min(1).max(240),
  kind: z.enum(['memory','document']),
  after: z.string().max(512).regex(/^(?:[A-Za-z0-9_-]+)?$/).default(''),
  limit: z.coerce.number().int().min(1).max(100).default(100),
}).strict();
export const documentListCursorSchema = z.object({
  createdAt: z.string().datetime(),
  id: z.string().uuid(),
}).strict();

export const documentSearchSchema = z.object({
  query: z.string().trim().min(1).max(500).refine((value) => !containsCredential(value), 'query appears to contain a credential'),
  scope: z.string().trim().min(1).max(240).optional(),
  limit: z.number().int().min(1).max(20).default(10),
}).strict();
