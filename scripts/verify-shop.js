import { readFile } from 'node:fs/promises';
import { parseEnv } from 'node:util';
import { openDeskDatabase } from '../src/db.js';
import { createOperations, exactOrderName, OperationsError } from '../src/operations.js';
import { resolveReportMonth } from '../src/returns.js';
import { canonicalShopDomain, createShopifySource, ShopifyError, shopifyApiVersion } from '../src/shopify.js';

const expectedFile = new URL('../data/shopify-verification.json', import.meta.url);
const privateEnvFile = new URL('../.env', import.meta.url);
const isCount = value => Number.isSafeInteger(value) && value >= 0;
const isStatus = value => value === null || (typeof value === 'string' && /^[a-z_]+$/.test(value));

function verificationError(code) {
  return new ShopifyError(code, 'Development-store verification could not proceed.');
}

function validateExpected(expected) {
  const { shop, timezone, readAllOrders, order, returns } = expected ?? {};
  const valid = typeof shop === 'string' && typeof timezone === 'string' &&
    typeof readAllOrders === 'boolean' && typeof order?.name === 'string' && exactOrderName(order.name) === order.name &&
    isStatus(order.financialStatus) && isStatus(order.fulfillmentStatus) && typeof order.cancelled === 'boolean' &&
    (order.shipmentCount === undefined || isCount(order.shipmentCount)) && Array.isArray(returns) && returns.length > 0 &&
    returns.every(report => report && typeof report.month === 'string' && resolveReportMonth(report.month, 0, 'UTC') === report.month &&
      isCount(report.totalUnits) && isCount(report.blankSkuUnits) &&
      report.blankSkuUnits <= report.totalUnits) &&
    new Set(returns.map(report => report.month)).size === returns.length;
  if (!valid) throw verificationError('verification_inputs_invalid');
}

export async function verifyShop({ envPath = privateEnvFile, expectedPath = expectedFile, ...transport } = {}) {
  const env = parseEnv(await readFile(envPath, 'utf8').catch(() => { throw verificationError('verification_env_unavailable'); }));
  let expected;
  try {
    expected = JSON.parse(await readFile(expectedPath, 'utf8'));
  } catch {
    throw verificationError('verification_inputs_unavailable');
  }
  validateExpected(expected);
  const domain = canonicalShopDomain(env.SHOPIFY_SHOP);
  if (domain !== canonicalShopDomain(expected.shop)) throw verificationError('verification_shop_mismatch');
  const source = createShopifySource({ ...transport, shop: domain, clientId: env.SHOPIFY_CLIENT_ID, clientSecret: env.SHOPIFY_CLIENT_SECRET });
  const context = await source.context();
  const database = openDeskDatabase(':memory:');
  try {
    const operations = createOperations({ database, source: { ...source, context: () => context }, now: transport.now });
    const { data: order } = await operations.execute('order', { order: expected.order.name });
    await operations.execute('refresh');
    const returns = [];
    for (const baseline of expected.returns) {
      const { data: report } = await operations.execute('returns', { month: baseline.month });
      returns.push({ month: baseline.month, processedTotal: report.totalUnits === baseline.totalUnits,
        missingSkuTotal: report.blankSkuUnits === baseline.blankSkuUnits });
    }
    return {
      adminApiVersion: shopifyApiVersion,
      timezone: { actual: context.timezone, match: context.timezone === expected.timezone },
      orderCoverage: { actual: context.orderHistory, match: context.orderHistory.readAllOrders === expected.readAllOrders },
      requiredScopesVerified: true,
      order: {
        exactName: order.orderName === expected.order.name,
        financialStatus: order.financialStatus === expected.order.financialStatus,
        fulfillmentStatus: order.fulfillmentStatus === expected.order.fulfillmentStatus,
        cancellation: order.cancellation.cancelled === expected.order.cancelled,
        ...(expected.order.shipmentCount === undefined ? {} : { shipmentCount: order.shipments?.length === expected.order.shipmentCount }),
      },
      returns,
    };
  } finally {
    database.close();
  }
}

if (import.meta.main) {
  try {
    const redacted = await verifyShop();
    console.log(JSON.stringify(redacted, null, 2));
    if (!redacted.timezone.match || !redacted.orderCoverage.match || Object.values(redacted.order).includes(false) ||
        redacted.returns.some(report => !report.processedTotal || !report.missingSkuTotal)) process.exitCode = 1;
  } catch (error) {
    const known = error instanceof ShopifyError || error instanceof OperationsError;
    const { operationName, httpStatus, issues, missing } = known ? error.details ?? {} : {};
    console.error(JSON.stringify({ code: known ? error.code : 'verification_failed', operationName, httpStatus, issues, missing }));
    process.exitCode = 1;
  }
}
