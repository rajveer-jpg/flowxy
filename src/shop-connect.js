import { randomUUID } from 'node:crypto';
import { readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseEnv } from 'node:util';
import { openDeskDatabase } from './db.js';
import { createOperations, exactOrderName, OperationsError } from './operations.js';
import { createShopifySource, ShopifyError, shopifyApiVersion } from './shopify.js';

const defaultEnvPath = fileURLToPath(new URL('../.env', import.meta.url));

function privateConfig(envPath, transport) {
  let bytes;
  let env;
  try {
    bytes = readFileSync(envPath);
    env = parseEnv(bytes.toString('utf8'));
  } catch {
    throw new ShopifyError('shopify_env_unavailable', 'Could not read the private project .env file.');
  }
  const source = createShopifySource({ ...transport, shop: env.SHOPIFY_SHOP, clientId: env.SHOPIFY_CLIENT_ID, clientSecret: env.SHOPIFY_CLIENT_SECRET });
  return { env, bytes, source };
}

function liveConfig(bytes, env) {
  if (env.DATA_MODE === 'live') return bytes;
  if ((env.DATA_MODE ?? 'setup') !== 'setup') {
    throw new ShopifyError('shopify_mode_invalid', 'Set DATA_MODE=setup before connecting Shopify.');
  }
  const original = bytes.toString('latin1');
  const modeLines = [...original.matchAll(/^[ \t]*(?:export[ \t]+)?DATA_MODE[ \t]*=.*$/gm)];
  const modeValue = /(^[ \t]*(?:export[ \t]+)?DATA_MODE[ \t]*=[ \t]*)(?:setup|"setup"|'setup')(?=[ \t]*(?:#[^\r\n]*)?\r?$)/m;
  const newline = original.includes('\r\n') ? '\r\n' : '\n';
  const updated = env.DATA_MODE === undefined && modeLines.length === 0
    ? `${original}${original && !original.endsWith('\n') ? newline : ''}DATA_MODE=live${newline}`
    : modeLines.length === 1 ? original.replace(modeValue, '$1live') : original;
  const next = Buffer.from(updated, 'latin1');
  const parsed = parseEnv(next.toString('utf8'));
  const { DATA_MODE: mode, ...other } = parsed;
  const { DATA_MODE: previousMode, ...previousOther } = env;
  if (mode !== 'live' || JSON.stringify(other) !== JSON.stringify(previousOther)) {
    throw new ShopifyError('shopify_mode_invalid', 'Use one explicit DATA_MODE=setup line in the private .env file.');
  }
  return next;
}

function activate(envPath, original, next) {
  const target = resolve(envPath);
  const temporary = join(dirname(target), `.env.connect-${randomUUID()}.tmp`);
  try {
    writeFileSync(temporary, next, { flag: 'wx', mode: statSync(target).mode & 0o777, flush: true });
    if (!readFileSync(target).equals(original)) {
      throw new ShopifyError('shopify_env_changed', 'The private .env changed during validation. Run the connection again.');
    }
    renameSync(temporary, target);
  } catch (error) {
    if (error instanceof ShopifyError) throw error;
    throw new ShopifyError('shopify_activation_failed', 'Could not atomically update the private .env file.');
  } finally {
    rmSync(temporary, { force: true });
  }
}

export async function checkShop({ envPath = defaultEnvPath, ...transport } = {}) {
  return privateConfig(envPath, transport).source.context();
}

export async function connectShop(orderName, { envPath = defaultEnvPath, database, ...transport } = {}) {
  const exactName = orderName === undefined ? null : exactOrderName(orderName);
  if (orderName !== undefined && !exactName) throw new ShopifyError('shopify_order_invalid', 'Use one exact known Shopify order name.');
  const { env, bytes, source } = privateConfig(envPath, transport);
  const next = liveConfig(bytes, env);
  const context = await source.context();
  if (exactName) {
    const order = await source.lookup(exactName);
    if (order?.orderName !== exactName) {
      throw new ShopifyError('shopify_known_order_missing', 'Shopify did not return the exact known order in the accessible order history.', context.orderHistory);
    }
  }

  const connection = database ?? openDeskDatabase();
  try {
    const operations = createOperations({ database: connection, source: { ...source, context: () => context }, now: transport.now });
    const refresh = await operations.execute('refresh');
    activate(envPath, bytes, next);
    return { source: refresh.source, snapshotAt: refresh.data.snapshotAt, months: refresh.data.months };
  } finally {
    if (!database) connection.close();
  }
}

if (import.meta.main) {
  const [, , command, order, ...extra] = process.argv;
  try {
    if (command === 'check' && order === undefined) {
      const shop = await checkShop();
      console.log(`Shopify API ${shopifyApiVersion} and required read scopes verified.`);
      console.log(shop.orderHistory.readAllOrders ? 'Order access includes older orders.' : 'Order access covers orders created within the last 60 days.');
    } else if (command === 'connect' && !extra.length) {
      const result = await connectShop(order);
      console.log(`Shopify API ${shopifyApiVersion} verified. A returns snapshot is saved for ${result.months.length} month(s). Start or restart Flowxy to use it.`);
      if (!result.source.orderHistory.readAllOrders) console.log('The saved report covers parent orders created within the last 60 days.');
    } else {
      throw new ShopifyError('shopify_usage', 'Use npm run check:shop or npm run connect:shop. To also verify an order, use npm run connect:shop -- "#knownOrder".');
    }
  } catch (error) {
    console.error(error instanceof ShopifyError || error instanceof OperationsError ? error.message : 'The Shopify command could not complete.');
    if (error.code === 'shopify_scan_limit') console.error(`Limit reached for ${error.details.dimension} (${error.details.limit}).`);
    process.exitCode = 1;
  }
}
