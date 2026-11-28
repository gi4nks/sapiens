import { SapiensClient } from '@gi4nks/sapiens/client';

const sapiens = new SapiensClient({ baseUrl: process.env.SAPIENS_URL || 'http://127.0.0.1:8787', token: process.env.SAPIENS_TOKEN });
const result = await sapiens.searchMemories({
  query: process.env.SAPIENS_QUERY || 'contesto autorizzato per il task selezionato',
  scope: process.env.SAPIENS_SCOPE || 'project:agent',
  limit: 5,
});
process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
