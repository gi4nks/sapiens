import { describe, expect, it } from 'vitest';
import { describeConnectorScopes, listConnectorScopeTemplates, parseConnectorScopes, scopesFromConnectorTemplate } from '../src/grant-policy.js';

describe('connector grant policy', () => {
  it('validates and explains exact memory and document capabilities by scope', () => {
    const scopes = parseConnectorScopes('memory:read:personal,document:read:personal,document:write:project:homo,memory:approve:personal,memory:read:personal');
    expect(scopes).toHaveLength(4);
    expect(describeConnectorScopes(scopes)).toEqual(expect.arrayContaining([
      expect.objectContaining({ scope: 'document:read:personal', description: expect.stringContaining('originals') }),
      expect.objectContaining({ scope: 'document:write:project:homo', description: expect.stringContaining('Register/upload/ingest') }),
      expect.objectContaining({ scope: 'memory:approve:personal', description: expect.stringContaining('Confirm/reject') }),
    ]));
  });

  it('offers least-privilege templates without issuing credentials', () => {
    expect(listConnectorScopeTemplates().map((template) => template.name)).toContain('document-uploader');
    expect(describeConnectorScopes(['document:manage:project:homo'])[0]).toMatchObject({
      scope: 'document:manage:project:homo', description: expect.stringContaining('retry or cancel'),
    });
    expect(scopesFromConnectorTemplate('document-uploader', 'project:homo')).toEqual(['document:write:project:homo']);
    expect(scopesFromConnectorTemplate('memory-reviewer', 'personal')).toEqual(['memory:read:personal', 'memory:approve:personal']);
    expect(scopesFromConnectorTemplate('document-uploader', 'project:homo')).not.toContain('document:read:project:homo');
    expect(scopesFromConnectorTemplate('document-manager', 'project:homo')).toContain('document:manage:project:homo');
    expect(() => scopesFromConnectorTemplate('owner-all', 'personal')).toThrow('invalid connector template');
  });

  it.each(['memory:admin:personal', 'document:approve:personal', 'document:read:', 'memory:read:'])('rejects unsupported scope %s', (scope) => {
    expect(() => parseConnectorScopes(scope)).toThrow('invalid connector scope');
  });
});
