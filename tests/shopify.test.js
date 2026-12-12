import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, rmdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { parseEnv } from 'node:util';
import { openDeskDatabase } from '../src/db.js';
import { createOperations } from '../src/operations.js';
import { checkShop, connectShop } from '../src/shop-connect.js';
import { canonicalShopDomain, createShopifySource, shopifyScanLimits } from '../src/shopify.js';
import { verifyShop } from '../scripts/verify-shop.js';

const domain = 'fixture-store.myshopify.com';
const storeKey = 'gid://shopify/Shop/10';
const liveKey = JSON.stringify(['live', storeKey]);
const demoKey = JSON.stringify(['demo', 'sumi-demo']);
const config = { shop: domain, clientId: 'fixture-id', clientSecret: 'fixture-secret' };
const now = () => Date.UTC(2027, 0, 1);
const contextData = (handles = ['read_orders', 'read_returns', 'read_all_orders']) => ({
  shop: { id: storeKey, name: 'Fixture Shop', myshopifyDomain: domain, ianaTimezone: 'Asia/Tokyo' },
  currentAppInstallation: { accessScopes: handles.map(handle => ({ handle })) },
});
const graph = (body, version = '2026-10') => Response.json(body, { headers: { 'X-Shopify-API-Version': version } });
const page = (nodes, next = null) => ({ nodes, pageInfo: { endCursor: next, hasNextPage: Boolean(next) } });

function fakeTransport(onGraph, onGrant) {
  let grants = 0;
  const calls = [];
  return {
    calls,
    get grants() { return grants; },
    fetchImpl: async (url, request) => {
      assert.equal(request.method, 'POST');
      assert.equal(request.redirect, 'error');
      assert.ok(request.signal instanceof AbortSignal);
      if (url === `https://${domain}/admin/oauth/access_token`) {
        assert.equal(request.headers['Content-Type'], 'application/x-www-form-urlencoded');
        assert.equal(request.body.get('grant_type'), 'client_credentials');
        assert.equal(request.body.get('client_id'), config.clientId);
        assert.equal(request.body.get('client_secret'), config.clientSecret);
        grants++;
        if (onGrant) await onGrant(grants);
        return Response.json({ access_token: `fixture-token-${grants}`, expires_in: 10 });
      }
      assert.equal(url, `https://${domain}/admin/api/2026-10/graphql.json`);
      assert.match(request.headers['X-Shopify-Access-Token'], /^fixture-token-\d+$/);
      const operation = JSON.parse(request.body);
      assert.match(operation.query.trim(), /^query Sumi/);
      calls.push({ ...operation, token: request.headers['X-Shopify-Access-Token'] });
      const data = await onGraph(operation);
      return data instanceof Response ? data : graph({ data });
    },
  };
}

const exactOrder = { id: 'gid://shopify/Order/42', name: '#1042' };
const nearbyOrder = { id: 'gid://shopify/Order/420', name: '#10420' };
const olderParent = { id: 'gid://shopify/Order/1', createdAt: '2025-04-01T00:00:00Z' };
const recentParent = { id: 'gid://shopify/Order/2' };
const returnBefore = { id: 'gid://shopify/Return/1', status: 'CLOSED', createdAt: '2026-12-31T14:59:59Z' };
const returnAfter = { id: 'gid://shopify/Return/2', status: 'OPEN', createdAt: '2026-12-31T15:00:00Z' };
const returnNewer = { id: 'gid://shopify/Return/3', status: 'CLOSED', createdAt: '2027-01-01T01:00:00Z' };
const uncounted = { id: 'gid://shopify/Return/4', status: 'REQUESTED', createdAt: '2027-01-01T01:00:00Z' };

function line(id, sku, processedQuantity) {
  return { __typename: 'ReturnLineItem', id, processedQuantity, fulfillmentLineItem: { lineItem: { sku } } };
}

function fixture({ missing = false, scopes, partial = false } = {}) {
  return ({ operationName, query, variables }) => {
    switch (operationName) {
      case 'SumiShopContext':
        assert.match(query, /shop\s*\{ id name myshopifyDomain ianaTimezone \}/);
        assert.match(query, /currentAppInstallation\s*\{ accessScopes \{ handle \} \}/);
        return contextData(scopes);
      case 'SumiOrderSearch':
        assert.equal(variables.query, 'name:"#1042"');
        return { orders: variables.after ? page(missing ? [nearbyOrder] : [exactOrder]) : page([nearbyOrder], 'search2') };
      case 'SumiOrderDetails':
        assert.equal(variables.id, exactOrder.id);
        assert.match(query, /displayFinancialStatus displayFulfillmentStatus cancelledAt cancelReason updatedAt/);
        assert.match(query, /fulfillments \{ name displayStatus trackingInfo \{ company number url \} \}/);
        return { order: { ...exactOrder, displayFinancialStatus: 'PARTIALLY_REFUNDED', displayFulfillmentStatus: 'FULFILLED',
          cancelledAt: null, cancelReason: null, updatedAt: '2027-01-01T02:00:00Z', fulfillments: [
            { name: '#1042.1', displayStatus: 'IN_TRANSIT', trackingInfo: [
              { company: 'Fixture Carrier', number: 'A1', url: 'https://example.test/track/A1' },
              { company: 'Fixture Carrier', number: 'A2', url: 'https://example.test/track/A2' },
            ] },
            { name: '#1042.2', displayStatus: null, trackingInfo: [] },
          ] } };
      case 'SumiReturnParents':
        assert.equal(variables.query, '-return_status:no_return');
        return { orders: variables.after ? page([recentParent]) : page([olderParent], 'parent2') };
      case 'SumiOrderReturns':
        assert.match(query, /returns\(first: \$first, after: \$after\)/);
        return { order: { id: variables.id, returns: variables.id === olderParent.id ?
          (variables.after ? page([returnAfter]) : page([returnBefore], 'return2')) : page([returnNewer, uncounted]) } };
      case 'SumiReturnLines': {
        assert.match(query, /id processedQuantity \.\.\. on ReturnLineItem \{ fulfillmentLineItem \{ lineItem \{ sku \} \} \}/);
        const repeated = line('line2', 'CUP', 3);
        const record = [returnBefore, returnAfter, returnNewer].find(item => item.id === variables.id);
        assert.ok(record, 'Only counted returns load their line items');
        if (partial && variables.after) {
          return graph({ data: { return: { ...record, returnLineItems: page([repeated]) } }, errors: [{
            message: 'private upstream error text',
            path: ['return', 'returnLineItems', 0, 'private value', 'processedQuantity'],
            extensions: { code: 'ACCESS_DENIED', fieldName: 'processedQuantity' },
          }] });
        }
        const items = record === returnBefore ? page([line('line1', 'OLD', 2)]) : record === returnNewer ? page([line('line4', 'CUP', 4)]) :
          variables.after ? page([repeated, { __typename: 'UnverifiedReturnLineItem', id: 'line3', processedQuantity: 1 }]) : page([repeated], 'line-page2');
        return { return: { ...record, returnLineItems: items } };
      }
      default: throw new Error('Unexpected fake operation.');
    }
  };
}

function localEnv(t) {
  const folder = mkdtempSync(join(tmpdir(), 'sumi-shopify-'));
  const envPath = join(folder, '.env');
  const original = `DATA_MODE=setup\r\nAI_PROVIDER=ollama\r\nSHOPIFY_SHOP=${domain}\r\nSHOPIFY_CLIENT_ID=${config.clientId}\r\nSHOPIFY_CLIENT_SECRET=${config.clientSecret}\r\n`;
  writeFileSync(envPath, original);
  t.after(() => {
    rmSync(envPath, { force: true });
    rmdirSync(folder);
  });
  return { envPath, original };
}

test('client credentials grant is shared by concurrent reads, cached, and renewed before expiry', async () => {
  let time = now();
  const gate = Promise.withResolvers();
  const mock = fakeTransport(() => contextData(), async count => { if (count === 1) await gate.promise; });
  const source = createShopifySource({ ...config, fetchImpl: mock.fetchImpl, now: () => time });
  const first = source.context();
  const second = source.context();
  assert.equal(mock.grants, 1);
  gate.resolve();
  const [a, b] = await Promise.all([first, second]);
  assert.deepEqual(a, b);
  assert.equal(a.shopName, 'Fixture Shop');
  assert.equal(a.timezone, 'Asia/Tokyo');
  assert.deepEqual(a.orderHistory, { readAllOrders: true, parentOrderWindowDays: null });
  time += 8000;
  await source.context();
  assert.equal(mock.grants, 1);
  time += 1000;
  await source.context();
  assert.equal(mock.grants, 2);
  assert.equal(mock.calls.at(-1).token, 'fixture-token-2');
  assert.equal(canonicalShopDomain('Fixture-Store'), domain);
  for (const bad of ['https://fixture-store.myshopify.com', 'a.myshopify.com.evil.test', 'a.myshopify.com:443', 'a.myshopify.com/']) {
    assert.throws(() => canonicalShopDomain(bad), { code: 'shopify_shop_invalid' });
  }
});

test('Shopify throttling has bounded retries and rejects a different served version', async () => {
  let attempts = 0;
  const waits = [];
  const mock = fakeTransport(() => {
    attempts++;
    if (attempts === 1) return new Response(null, { status: 429, headers: { 'Retry-After': '1' } });
    if (attempts === 2) return graph({ errors: [{ extensions: { code: 'THROTTLED' } }] });
    return contextData(['read_orders', 'read_returns']);
  });
  const source = createShopifySource({ ...config, fetchImpl: mock.fetchImpl, sleep: async ms => waits.push(ms) });
  assert.deepEqual((await source.context()).orderHistory, { readAllOrders: false, parentOrderWindowDays: 60 });
  assert.deepEqual(waits, [1000, 500]);
  assert.equal(mock.grants, 1);

  const limited = fakeTransport(() => new Response(null, { status: 429 }));
  await assert.rejects(createShopifySource({ ...config, fetchImpl: limited.fetchImpl, sleep: async () => {} }).context(), { code: 'shopify_throttled' });
  assert.equal(limited.calls.length, 3);
  const wrong = fakeTransport(() => graph({ data: contextData() }, '2026-07'));
  await assert.rejects(createShopifySource({ ...config, fetchImpl: wrong.fetchImpl }).context(), { code: 'shopify_api_version' });
});

test('Shopify regrants once after a 401 and aborts a stalled network call', async () => {
  let first = true;
  const mock = fakeTransport(() => {
    if (!first) return contextData();
    first = false;
    return new Response(null, { status: 401 });
  });
  await createShopifySource({ ...config, fetchImpl: mock.fetchImpl }).context();
  assert.equal(mock.grants, 2);
  let signal;
  const stalled = createShopifySource({ ...config, timeoutMs: 20, fetchImpl: (url, options) => {
    signal = options.signal;
    return new Promise(() => {});
  } });
  await assert.rejects(stalled.context(), { code: 'shopify_timeout' });
  assert.equal(signal.aborted, true);
});

test('Shopify finds an exact order on a later page with every shipment tracking entry', async () => {
  const mock = fakeTransport(fixture());
  const source = createShopifySource({ ...config, fetchImpl: mock.fetchImpl });
  const order = await source.lookup('#1042');
  assert.equal(order.id, exactOrder.id);
  assert.equal(order.financialStatus, 'partially_refunded');
  assert.equal(order.fulfillmentStatus, 'fulfilled');
  assert.equal(order.cancellation.cancelled, false);
  assert.equal(order.shipments.length, 2);
  assert.equal(order.shipments[0].name, '#1042.1');
  assert.equal(order.shipments[0].status, 'in_transit');
  assert.deepEqual(order.shipments[0].trackingInfo.map(item => item.trackingNumber), ['A1', 'A2']);
  assert.deepEqual(order.shipments[1].trackingLinks, []);
  assert.deepEqual(mock.calls.map(call => call.operationName), ['SumiOrderSearch', 'SumiOrderSearch', 'SumiOrderDetails']);
});

test('Shopify scans all three pagination levels and saves only complete data', async (t) => {
  const database = openDeskDatabase(':memory:');
  t.after(() => database.close());
  let phase = 'success';
  const mock = fakeTransport(operation => {
    if (phase === 'offline') return new Response(null, { status: 503 });
    return fixture({ partial: phase === 'partial' })(operation);
  });
  const source = createShopifySource({ ...config, fetchImpl: mock.fetchImpl, now });
  const operations = createOperations({ database, source, now });
  await operations.execute('refresh');
  const saved = database.getSnapshot(liveKey);
  assert.deepEqual(Object.keys(saved.months).sort(), ['2026-12', '2027-01']);
  assert.deepEqual(saved.months['2026-12'].items, [{ sku: 'OLD', units: 2 }]);
  assert.deepEqual(saved.months['2027-01'], { items: [{ sku: 'CUP', units: 7 }], blankSkuUnits: 1, totalUnits: 8 });
  assert.ok(mock.calls.some(call => call.operationName === 'SumiReturnParents' && call.variables.after === 'parent2'));
  assert.ok(mock.calls.some(call => call.operationName === 'SumiOrderReturns' && call.variables.id === olderParent.id && call.variables.after === 'return2'));
  assert.ok(mock.calls.some(call => call.operationName === 'SumiReturnLines' && call.variables.after === 'line-page2'));

  phase = 'partial';
  await assert.rejects(operations.execute('refresh'), {
    code: 'shopify_graphql_error',
    details: {
      operationName: 'SumiReturnLines',
      issues: [{ code: 'ACCESS_DENIED', field: 'processedQuantity', path: ['return', 'returnLineItems', 'processedQuantity'] }],
      priorSnapshotAt: saved.timestamp,
    },
  });
  assert.deepEqual(database.getSnapshot(liveKey), saved);
  phase = 'offline';
  const callCount = mock.calls.length;
  const report = await operations.execute('returns', { month: 'this month' });
  assert.equal(report.data.totalUnits, 8);
  assert.equal(mock.calls.length, callCount);
  assert.deepEqual(report.source.orderHistory, { readAllOrders: true, parentOrderWindowDays: null });
});

test('check reads the private env and connect activates only after publishing the staged store snapshot', async (t) => {
  const { envPath, original } = localEnv(t);
  const database = openDeskDatabase(':memory:');
  t.after(() => database.close());
  database.saveSnapshot(demoKey, { fixture: 'demo' });
  const limited = ['read_orders', 'read_returns'];
  const mock = fakeTransport(operation => {
    assert.equal(readFileSync(envPath, 'utf8'), original);
    return fixture({ scopes: limited })(operation);
  });
  const wrapDatabase = { ...database, saveSnapshot(key, snapshot) {
    assert.equal(readFileSync(envPath, 'utf8'), original);
    assert.equal(key, liveKey);
    database.saveSnapshot(key, snapshot);
  } };
  const found = await checkShop({ envPath, fetchImpl: mock.fetchImpl });
  assert.equal(found.orderHistory.readAllOrders, false);
  assert.equal(parseEnv(readFileSync(envPath, 'utf8')).DATA_MODE, 'setup');
  const connected = await connectShop('#1042', { envPath, database: wrapDatabase, fetchImpl: mock.fetchImpl, now });
  assert.equal(connected.source.storeKey, storeKey);
  assert.equal(connected.source.orderHistory.readAllOrders, false);
  assert.equal(readFileSync(envPath, 'utf8'), original.replace('DATA_MODE=setup', 'DATA_MODE=live'));
  assert.equal(database.getSnapshot(liveKey).timestamp, connected.snapshotAt);
  assert.deepEqual(database.getSnapshot(demoKey), { fixture: 'demo' });
  const restarted = createOperations({ database, source: createShopifySource({ ...config, fetchImpl: fakeTransport(fixture({ scopes: limited })).fetchImpl }), now });
  assert.equal((await restarted.execute('store')).data.lastSuccessfulRefresh, connected.snapshotAt);
});

test('a store without a known order can connect and refresh an existing connection', async (t) => {
  const { envPath } = localEnv(t);
  const database = openDeskDatabase(':memory:');
  t.after(() => database.close());
  const mock = fakeTransport(fixture({ missing: true }));
  const options = { envPath, database, fetchImpl: mock.fetchImpl, now };
  for (let run = 0; run < 2; run++) {
    assert.equal((await connectShop(undefined, options)).source.storeKey, storeKey);
    assert.equal(parseEnv(readFileSync(envPath, 'utf8')).DATA_MODE, 'live');
  }
  assert.ok(!mock.calls.some(call => call.operationName === 'SumiOrderSearch' || call.operationName === 'SumiOrderDetails'));
});

test('failed Shopify cutovers preserve setup mode and existing snapshots', async (t) => {
  const { envPath, original } = localEnv(t);
  const database = openDeskDatabase(':memory:');
  t.after(() => database.close());
  database.saveSnapshot(liveKey, { fixture: 'previous' });
  const scenarios = [
    [fixture({ missing: true }), {}, 'shopify_known_order_missing'],
    [fixture({ scopes: ['read_orders'] }), {}, 'shopify_scopes_missing'],
    [fixture({ partial: true }), {}, 'shopify_graphql_error'],
    [fixture(), { limits: { ...shopifyScanLimits, parentOrders: 1 } }, 'shopify_scan_limit'],
    [() => graph({ data: contextData() }, '2026-07'), {}, 'shopify_api_version'],
  ];
  for (const [response, options, code] of scenarios) {
    const mock = fakeTransport(response);
    await assert.rejects(connectShop('#1042', { envPath, database, fetchImpl: mock.fetchImpl, now, ...options }), { code });
    assert.equal(readFileSync(envPath, 'utf8'), original);
    assert.deepEqual(database.getSnapshot(liveKey), { fixture: 'previous' });
    if (code === 'shopify_known_order_missing') {
      assert.ok(!mock.calls.some(call => call.operationName === 'SumiOrderDetails' || call.operationName === 'SumiReturnParents'));
    }
  }
});

test('development-store verification blocks a different host and returns comparisons without order payloads', async (t) => {
  const { envPath, original } = localEnv(t);
  const expectedPath = join(dirname(envPath), 'shopify-verification.json');
  const expected = {
    shop: 'different-fixture.myshopify.com', timezone: 'Asia/Tokyo', readAllOrders: true,
    order: { name: '#1042', financialStatus: 'partially_refunded', fulfillmentStatus: 'fulfilled', cancelled: false, shipmentCount: 2 },
    returns: [{ month: '2027-01', totalUnits: 8, blankSkuUnits: 1 }, { month: '2026-12', totalUnits: 2, blankSkuUnits: 1 }],
  };
  const mock = fakeTransport(fixture());
  const options = { envPath, expectedPath, fetchImpl: mock.fetchImpl, now };
  try {
    writeFileSync(expectedPath, JSON.stringify(expected));
    await assert.rejects(verifyShop(options), { code: 'verification_shop_mismatch' });
    assert.equal(mock.grants, 0);
    writeFileSync(expectedPath, JSON.stringify({ ...expected, shop: domain }));
    assert.deepEqual(await verifyShop(options), {
      adminApiVersion: '2026-10',
      timezone: { actual: 'Asia/Tokyo', match: true },
      orderCoverage: { actual: { readAllOrders: true, parentOrderWindowDays: null }, match: true },
      requiredScopesVerified: true,
      order: { exactName: true, financialStatus: true, fulfillmentStatus: true, cancellation: true, shipmentCount: true },
      returns: [{ month: '2027-01', processedTotal: true, missingSkuTotal: true },
        { month: '2026-12', processedTotal: true, missingSkuTotal: false }],
    });
    assert.equal(readFileSync(envPath, 'utf8'), original);
  } finally {
    rmSync(expectedPath, { force: true });
  }
});
