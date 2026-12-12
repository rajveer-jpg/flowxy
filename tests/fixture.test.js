import assert from 'node:assert/strict';
import test from 'node:test';
import { openDeskDatabase } from '../src/db.js';
import { createFixtureSource } from './fixtures/shop.js';
import { createOperations } from '../src/operations.js';

test('order fixture covers the supported shipment and refund states', () => {
  const demo = createFixtureSource();
  assert.equal(demo.context().timezone, 'Asia/Tokyo');

  const inTransit = demo.lookup('#1042');
  assert.equal(inTransit.financialStatus, 'paid');
  assert.equal(inTransit.fulfillmentStatus, 'fulfilled');
  assert.equal(inTransit.shipments[0].status, 'in_transit');
  assert.ok(inTransit.shipments[0].trackingNumber);

  const partiallyRefunded = demo.lookup(' 1043 ');
  assert.equal(partiallyRefunded.financialStatus, 'partially_refunded');
  assert.equal(partiallyRefunded.shipments.length, 2);
  assert.equal(partiallyRefunded.shipments.filter(({ trackingNumber }) => trackingNumber === null).length, 1);
  assert.equal(demo.lookup('#1044').financialStatus, 'refunded');

  const unfulfilled = demo.lookup('#1045');
  assert.equal(unfulfilled.fulfillmentStatus, 'unfulfilled');
  assert.deepEqual(unfulfilled.shipments, []);
  assert.equal(demo.lookup('#9999'), null);
});

test('store-keyed snapshot seeds the requested units and rolls over at Tokyo midnight', async (t) => {
  const database = openDeskDatabase(':memory:');
  t.after(() => database.close());
  let time = Date.UTC(2026, 11, 31, 14, 59);
  const demo = createFixtureSource(() => time);
  const operations = createOperations({ database, source: demo, now: () => time });
  const { storeKey } = demo.context();
  const key = JSON.stringify(['live', storeKey]);
  database.saveSnapshot(key, {
    source: demo.context(), timestamp: '2026-12-31T14:00:00Z',
    months: { '2026-12': { items: [{ sku: 'OLD', units: 2 }], blankSkuUnits: 0, totalUnits: 2 } },
  });
  assert.equal((await operations.execute('store')).data.dailyReturns, null);
  assert.equal((await operations.execute('returns', { month: '2026-12' })).data.totalUnits, 2);

  const beforeMidnight = await operations.execute('refresh');
  assert.deepEqual(beforeMidnight.data.months, ['2026-11', '2026-12']);
  assert.deepEqual(beforeMidnight.data.dailyReturns.at(-1), { date: '2026-12-31', totalUnits: 0 });
  assert.equal(database.getSnapshot(JSON.stringify(['live', storeKey])).timestamp, beforeMidnight.timestamp);
  database.saveSnapshot('other-store', { processedUnits: [] });

  time += 60 * 1000;
  const atMidnight = await operations.execute('refresh');
  assert.equal(atMidnight.source.storeKey, storeKey);
  assert.equal(atMidnight.source.timezone, 'Asia/Tokyo');
  assert.deepEqual(atMidnight.data.months, ['2026-12', '2027-01']);
  assert.deepEqual(atMidnight.data.dailyReturns.at(-1), { date: '2027-01-01', totalUnits: 13 });
  const current = await operations.execute('returns', { month: 'this month' });
  assert.equal(current.data.filters.month, '2027-01');
  assert.deepEqual(current.data.items, [
      { sku: 'LINEN-INDIGO-M', units: 7 },
      { sku: 'CUP-ASH', units: 3 },
      { sku: 'TRAY-OAK', units: 2 },
  ]);
  assert.equal(current.data.blankSkuUnits, 1);
  const prior = await operations.execute('returns', { month: 'last month' });
  assert.equal(prior.data.filters.month, '2026-12');
  assert.deepEqual(prior.data.items, [
      { sku: 'CUP-ASH', units: 5 },
      { sku: 'TRAY-OAK', units: 3 },
  ]);
  assert.equal(database.getSnapshot(JSON.stringify(['live', storeKey])).timestamp, atMidnight.timestamp);
  assert.deepEqual(database.getSnapshot('other-store'), { processedUnits: [] });
});
