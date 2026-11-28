const scopePattern = /^(?:memory:(?:read|write|infer|approve|delete|export|edit-confirmed|feedback):|document:(?:read|write|delete|manage):)[a-z0-9._:-]+$/;

export function parseConnectorScopes(input: string): string[] {
  const scopes = [...new Set(input.split(',').map((scope) => scope.trim()).filter(Boolean))];
  if (!scopes.length || scopes.some((scope) => !scopePattern.test(scope))) throw new Error('invalid connector scope');
  return scopes;
}

const descriptions: Record<string, string> = {
  'memory:read': 'Read memories in scope',
  'memory:write': 'Propose/correct memories in scope (confirmed edits still need owner capability)',
  'memory:infer': 'Send explicitly selected input to inference in scope',
  'memory:approve': 'Confirm/reject memory proposals and manage owner policies in scope',
  'memory:edit-confirmed': 'Directly correct confirmed memories in scope',
  'memory:delete': 'Permanently forget memories; compatibility alias can delete documents',
  'memory:export': 'Export memories in scope',
  'memory:feedback': 'Submit retrieval feedback in scope',
  'document:read': 'List/search/read document metadata, chunks, citations and originals in scope',
  'document:write': 'Register/upload/ingest documents in scope',
  'document:delete': 'Delete documents in scope',
  'document:manage': 'Inspect document jobs and retry or cancel ingestion in scope',
};

const scopeTemplates = {
  'memory-reader': { description: 'Read memories without write, approval or deletion', capabilities: ['memory:read'] },
  'memory-proposer': { description: 'Read and propose/correct memories, without approval or deletion', capabilities: ['memory:read', 'memory:write'] },
  'memory-reviewer': { description: 'Read and review proposals, without edits or deletion', capabilities: ['memory:read', 'memory:approve'] },
  'document-reader': { description: 'Read corpus, snippets, citations and originals', capabilities: ['document:read'] },
  'document-uploader': { description: 'Upload and ingest documents without corpus read or deletion', capabilities: ['document:write'] },
  'document-manager': { description: 'Read, ingest, manage jobs and delete documents', capabilities: ['document:read', 'document:write', 'document:delete', 'document:manage'] },
} as const;

export function listConnectorScopeTemplates() {
  return Object.entries(scopeTemplates).map(([name, template]) => ({ name, description: template.description, capabilities: template.capabilities }));
}

export function scopesFromConnectorTemplate(name: string, scope: string): string[] {
  const template = scopeTemplates[name as keyof typeof scopeTemplates];
  if (!template || !/^[a-z0-9._:-]{1,240}$/i.test(scope)) throw new Error('invalid connector template or scope');
  const scopes = template.capabilities.map((capability) => `${capability}:${scope}`);
  parseConnectorScopes(scopes.join(','));
  return scopes;
}

export function describeConnectorScopes(scopes: string[]) {
  return [...new Set(scopes)].sort().map((scope) => {
    const capability = Object.keys(descriptions).find((candidate) => scope.startsWith(`${candidate}:`)) ?? scope.slice(0, scope.lastIndexOf(':'));
    return { scope, capability, description: descriptions[capability] ?? 'Unknown capability' };
  });
}
