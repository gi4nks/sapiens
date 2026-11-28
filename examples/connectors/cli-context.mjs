import { SapiensClient } from '@gi4nks/sapiens/client';

const sapiens = new SapiensClient({ baseUrl: process.env.SAPIENS_URL || 'http://127.0.0.1:8787', token: process.env.SAPIENS_TOKEN });
const result = await sapiens.getContext({
  query: process.env.SAPIENS_QUERY || 'contesto del progetto selezionato',
  scope: process.env.SAPIENS_SCOPE || 'project:cli',
  purpose: 'cli-workspace',
  includeDocuments: false,
  limit: 5,
});
process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
