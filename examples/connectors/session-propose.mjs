import { SapiensClient } from '@gi4nks/sapiens/client';

const key = process.env.SAPIENS_IDEMPOTENCY_KEY;
if (!key) throw new Error('Set a stable SAPIENS_IDEMPOTENCY_KEY before a proposal call.');
const sapiens = new SapiensClient({ baseUrl: process.env.SAPIENS_URL || 'http://127.0.0.1:8787', token: process.env.SAPIENS_TOKEN });
const result = await sapiens.proposeMemory({
  content: 'Selected fact supplied explicitly by the session connector.',
  kind: 'fact',
  horizon: 'medium',
  scope: process.env.SAPIENS_SCOPE || 'session:history',
  topic: 'selected-session-fact',
  confidence: 0.8,
  source: { type: 'user_input', reference: 'session-selected-item' },
}, { idempotencyKey: key });
process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
