import { SapiensClient } from '@gi4nks/sapiens/client';

const sapiens = new SapiensClient({ baseUrl: process.env.SAPIENS_URL || 'http://127.0.0.1:8787', token: process.env.SAPIENS_TOKEN });
const result = await sapiens.getContext({
  query: process.env.SAPIENS_QUERY || 'decisioni e convenzioni del repository',
  scope: process.env.SAPIENS_SCOPE || 'project:sapiens',
  purpose: 'codex-task',
  includeDocuments: false,
  limit: 5,
  tokenBudget: 1200,
});
process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
