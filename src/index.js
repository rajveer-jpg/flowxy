import { once } from 'node:events';
import { createAi } from './ai.js';
import { openDeskDatabase } from './db.js';
import { createOperations } from './operations.js';
import { createFlowxyServer } from './server.js';
import { createShopifySource } from './shopify.js';

const host = '127.0.0.1';
const port = Number(process.env.PORT || '4173');
const dataMode = process.env.DATA_MODE || 'setup';
const aiProvider = process.env.AI_PROVIDER || 'rules';
const aiModel = process.env.AI_MODEL?.trim() || (aiProvider === 'hosted' ? '' : 'qwen2.5:1.5b');

if (!Number.isInteger(port) || port < 0 || port > 65535) {
  throw new Error('PORT must be an integer from 0 to 65535.');
}
if (dataMode !== 'live') throw new Error('Complete Shopify setup with npm run connect:shop, then start Flowxy. See docs/INTEGRATION.md.');

const ai = createAi({ provider: aiProvider, model: aiModel, chatUrl: process.env.AI_CHAT_URL, apiKey: process.env.AI_API_KEY });

const database = openDeskDatabase();
try {
  const source = createShopifySource({ shop: process.env.SHOPIFY_SHOP,
    clientId: process.env.SHOPIFY_CLIENT_ID, clientSecret: process.env.SHOPIFY_CLIENT_SECRET });
  const operations = createOperations({ database, source, refundPolicyNote: process.env.REFUND_POLICY_NOTE, ai });
  const server = createFlowxyServer({ database, operations, syncToken: process.env.SYNC_TOKEN,
    assistantToken: process.env.ASSISTANT_TOKEN, publicOrigin: process.env.PUBLIC_ORIGIN });
  const stop = () => server.close();
  const closed = once(server, 'close');
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  try {
    server.listen(port, host, () => {
      console.log(`Flowxy is listening on http://${host}:${server.address().port}/`);
      if (process.env.PUBLIC_ORIGIN) console.log(`Public address ${process.env.PUBLIC_ORIGIN}`);
      console.log(`Data mode ${dataMode}, AI provider ${aiProvider}, AI model ${aiModel}`);
    });
    await closed;
  } finally {
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
  }
} finally {
  database.close();
}
