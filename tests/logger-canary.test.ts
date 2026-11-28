import { execFileSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';

describe('production request logger redaction', () => {
  it('does not emit URL, body, authorization or thrown-error canaries', () => {
    const output = execFileSync(process.execPath, ['--import', 'tsx', 'tests/fixtures/logger-canary.mjs'], {
      encoding: 'utf8', env: { PATH: process.env.PATH, NODE_ENV: 'production' },
    });
    for (const canary of ['F32_AUTH_CANARY_7c92d4', 'F32_URL_CANARY_a421cc', 'F32_BODY_CANARY_3bd7e0', 'F32_ERROR_CANARY_01f8aa']) {
      expect(output).not.toContain(canary);
    }
    expect(output).toContain('request failed');
    expect(output).toContain('internal_error');
  });
});
