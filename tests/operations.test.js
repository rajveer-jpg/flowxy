import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { createAi } from '../src/ai.js';
import { openDeskDatabase } from '../src/db.js';
import { createFixtureSource } from './fixtures/shop.js';
import { createOperations } from '../src/operations.js';
import { createFlowxyServer } from '../src/server.js';
import { manageStaff } from '../src/staff.js';

const january = Date.UTC(2026, 11, 31, 15);

async function desk(t, { now = () => january, source = createFixtureSource(now), syncToken, refundPolicyNote, ai } = {}) {
  const database = openDeskDatabase(':memory:');
  const operations = createOperations({ database, source, now, refundPolicyNote, ai });
  const server = createFlowxyServer({ database, now, operations, syncToken });
  t.after(async () => {
    try {
      await server[Symbol.asyncDispose]();
    } finally {
      database.close();
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = `http://127.0.0.1:${server.address().port}`;
  const account = await manageStaff(database, 'create', 'ops-test');
  const login = await fetch(`${origin}/api/login`, {
    method: 'POST',
    headers: { Origin: origin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: account.username, password: account.password }),
  });
  assert.equal(login.status, 200);
  await login.json();
  const cookie = login.headers.get('set-cookie').split(';', 1)[0];

  async function request(path, { body, method = body === undefined ? 'GET' : 'POST', staff = true, bearer, browser = true } = {}) {
    const headers = {};
    if (staff) headers.Cookie = cookie;
    if (bearer) headers.Authorization = `Bearer ${bearer}`;
    if (browser && method === 'POST') headers.Origin = origin;
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const response = await fetch(`${origin}/api/${path}`, {
      method, headers, body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() };
  }
  return request;
}

test('staff reads typed store, exact orders, visible missing data, and editable refund drafts', async (t) => {
  const policy = 'Our support team can review exceptions on request.';
  const request = await desk(t, { refundPolicyNote: policy });
  for (const [route, body] of Object.entries({ order: {}, draft: {}, returns: {}, refresh: {}, ask: {}, store: undefined })) {
    assert.equal((await request(route, { body, staff: false })).status, 401);
  }

  const store = await request('store');
  assert.equal(store.status, 200);
  assert.equal(store.body.type, 'store');
  assert.equal(store.body.source.mode, 'live');
  assert.equal(store.body.data.timezone, 'Asia/Tokyo');
  assert.deepEqual(store.body.data.historyMonths, []);
  assert.equal(store.body.data.lastSuccessfulRefresh, null);
  assert.equal(store.body.timestamp, '2026-12-31T15:00:00.000Z');

  const exact = await request('order', { body: { order: '#1042' } });
  assert.equal(exact.body.type, 'order');
  assert.equal(exact.body.data.orderName, '#1042');
  assert.equal(exact.body.data.financialStatus, 'paid');
  assert.equal(exact.body.data.fulfillmentStatus, 'fulfilled');
  assert.equal(exact.body.data.cancellation.cancelled, false);
  assert.ok(exact.body.data.updatedAt);
  assert.equal(exact.body.data.shipments[0].status, 'in_transit');
  assert.equal(exact.body.data.shipments[0].carrier, 'Demo Parcel');
  assert.equal(exact.body.data.shipments[0].trackingLinks.length, 1);
  const notExact = await request('order', { body: { order: '#10420' } });
  assert.equal(notExact.status, 404);
  assert.equal(notExact.body.code, 'order_not_found');
  assert.equal(notExact.body.source.storeKey, store.body.source.storeKey);
  assert.equal((await request('order', { body: { order: '#1042 #1043' } })).status, 400);

  const partial = await request('order', { body: { order: '#1043' } });
  assert.equal(partial.body.data.shipments.length, 2);
  assert.equal(partial.body.data.shipments[1].trackingNumber, null);
  assert.deepEqual(partial.body.data.shipments[1].trackingLinks, []);
  assert.ok(partial.body.data.missing.includes('shipments[1].trackingNumber'));
  assert.ok(partial.body.data.missing.includes('shipments[1].trackingLinks'));

  for (const [order, state] of [['#1043', 'partially_refunded'], ['#1044', 'fully_refunded'], ['#1045', 'needs_review']]) {
    const draft = await request('draft', { body: { order } });
    assert.equal(draft.status, 200);
    assert.equal(draft.body.type, 'draft');
    assert.equal(draft.body.data.state, state);
    assert.equal(draft.body.data.editable, true);
    assert.ok(draft.body.data.text.split('\n\n').includes(policy));
  }
});

test('provider order lookup checks identifiers and removes unsafe tracking URLs', async (t) => {
  const fixture = createFixtureSource();
  const request = await desk(t, { source: {
    ...fixture,
    lookup(name) {
      if (name === '#1042') return { orderName: '#10420' };
      if (name === '#10420') return { orderName: name };
      return { orderName: name, shipments: [{ trackingLinks: [
        'http://carrier.example/tracking', 'https://user@carrier.example/tracking',
        'javascript:void(0)', 'https://carrier.example/tracking',
      ] }] };
    },
  } });
  assert.equal((await request('order', { body: { order: '#1042' } })).status, 404);
  const exact = await request('order', { body: { order: '#10420' } });
  const shipment = await request('order', { body: { order: '#1043' } });
  assert.deepEqual(shipment.body.data.shipments[0].trackingLinks, ['https://carrier.example/tracking']);
  assert.equal(exact.body.data.orderName, '#10420');
  assert.equal(exact.body.data.financialStatus, null);
  assert.equal(exact.body.data.shipments, null);
  assert.equal(exact.body.data.cancellation.cancelled, null);
  assert.ok(exact.body.data.missing.includes('updatedAt'));
});

test('returns count processed lines by creation month, with exact SKUs, blank SKU units and zeros', async (t) => {
  const demo = createFixtureSource();
  const line = (id, sku, processedQuantity) => ({ id, sku, processedQuantity, requestedQuantity: 50 });
  const before = '2026-12-31T14:59:59Z';
  const after = '2026-12-31T15:00:00Z';
  const repeated = line('split-1', 'SKU', 2);
  const source = {
    ...demo,
    snapshot() {
      return { ...demo.context(), returns: [
        { status: 'OPEN', createdAt: before, lines: [line('dec', 'CUP', 5)] },
        { status: 'OPEN', createdAt: after, lines: [repeated, line('lower', 'sku', 3), line('blank-1', null, 1)] },
        { status: 'CLOSED', createdAt: after, lines: [repeated, line('split-2', 'SKU', 1), line('blank-2', ' ', 2), line('zero', 'SKIP', 0)] },
        { status: 'REQUESTED', createdAt: after, lines: [line('ignored', 'SKU', 25)] },
      ] };
    },
  };
  const request = await desk(t, { source });
  const current = (await request('returns', { body: { month: 'this month' } })).body.data;
  assert.deepEqual(current.filters, { month: '2027-01', timezone: 'Asia/Tokyo', returnStatuses: ['OPEN', 'CLOSED'], dateField: 'return.createdAt' });
  assert.deepEqual(current.items, [{ sku: 'SKU', units: 3 }, { sku: 'sku', units: 3 }]);
  assert.equal(current.blankSkuUnits, 3);
  assert.equal(current.totalUnits, 9);
  const prior = (await request('returns', { body: { month: 'last month' } })).body.data;
  assert.equal(prior.filters.month, '2026-12');
  assert.deepEqual(prior.items, [{ sku: 'CUP', units: 5 }]);
  const zero = await request('returns', { body: { month: '2026-10' } });
  assert.equal(zero.status, 200);
  assert.deepEqual(zero.body.data.items, []);
  assert.equal(zero.body.data.totalUnits, 0);
  assert.equal(zero.body.data.blankSkuUnits, 0);
  const store = (await request('store')).body.data;
  assert.deepEqual(store.dailyReturns, [
    { date: '2026-12-26', totalUnits: 0 },
    { date: '2026-12-27', totalUnits: 0 },
    { date: '2026-12-28', totalUnits: 0 },
    { date: '2026-12-29', totalUnits: 0 },
    { date: '2026-12-30', totalUnits: 0 },
    { date: '2026-12-31', totalUnits: 5 },
    { date: '2027-01-01', totalUnits: 9 },
  ]);
  assert.deepEqual(store.minuteReturns.slice(-2), [
    { timestamp: '2026-12-31T14:59:00.000Z', totalUnits: 5 },
    { timestamp: '2026-12-31T15:00:00.000Z', totalUnits: 9 },
  ]);
  assert.equal((await request('returns', { body: { month: '2026-13' } })).status, 400);
});

test('live chart refresh reuses recent snapshots and advances after one minute', async (t) => {
  let time = january;
  let scans = 0;
  const now = () => time;
  const demo = createFixtureSource(now);
  const source = { ...demo, snapshot() { scans++; return demo.snapshot(); } };
  const request = await desk(t, { source, now });
  const initial = (await request('refresh', { body: {} })).body.data;

  time += 59_999;
  const cached = (await request('refresh', { body: { automatic: true } })).body.data;
  assert.deepEqual(cached, initial);
  assert.equal(scans, 1);

  time++;
  const updated = (await request('refresh', { body: { automatic: true } })).body.data;
  assert.deepEqual(updated.minuteReturns.slice(-2), [
    { timestamp: '2026-12-31T15:00:00.000Z', totalUnits: 13 },
    { timestamp: '2026-12-31T15:01:00.000Z', totalUnits: 0 },
  ]);
  assert.equal(updated.minuteReturns.length, 7);
  assert.equal(scans, 2);
  await request('refresh', { body: {} });
  assert.equal(scans, 3);
});

test('staff and bearer refresh share a single operation and failures preserve the prior report', { timeout: 5000 }, async (t) => {
  let time = january;
  const demo = createFixtureSource(() => time);
  const started = Promise.withResolvers();
  const secondContext = Promise.withResolvers();
  const release = Promise.withResolvers();
  t.after(release.resolve);
  let contexts = 0;
  let loads = 0;
  let fail = false;
  const source = {
    ...demo,
    context() {
      if (++contexts === 2) secondContext.resolve();
      return demo.context();
    },
    async snapshot() {
      loads++;
      started.resolve();
      await release.promise;
      if (fail) throw new Error('upstream failure');
      return demo.snapshot();
    },
  };
  const syncToken = randomBytes(32).toString('hex');
  const request = await desk(t, { source, syncToken, now: () => time });
  assert.equal((await request('jobs/returns', { method: 'POST' })).status, 401);
  assert.equal((await request('jobs/returns', { method: 'POST', browser: false, bearer: 'wrong', staff: false })).status, 401);
  assert.equal((await request('refresh', { body: {}, bearer: syncToken, staff: false })).status, 401);
  const staffRefresh = request('refresh', { body: {} });
  await started.promise;
  const machineRefresh = request('jobs/returns', { method: 'POST', browser: false, bearer: syncToken, staff: false });
  try {
    await secondContext.promise;
    await setImmediate();
  } finally {
    release.resolve();
  }
  const [staff, machine] = await Promise.all([staffRefresh, machineRefresh]);
  assert.equal(staff.status, 200);
  assert.deepEqual(staff, machine);
  assert.equal(loads, 1);

  const original = await request('returns', { body: { month: 'this month' } });
  fail = true;
  time += 60 * 1000;
  const failure = await request('refresh', { body: {} });
  assert.equal(failure.status, 502);
  assert.equal(failure.body.code, 'refresh_failed');
  assert.equal(failure.body.details.priorSnapshotAt, original.body.data.snapshotAt);
  const recovered = await request('returns', { body: { month: 'this month' } });
  assert.equal(recovered.status, 200);
  assert.deepEqual(recovered.body.data, original.body.data);
  const store = await request('store');
  assert.deepEqual(store.body.data.historyMonths, ['2026-12', '2027-01']);
  assert.deepEqual(store.body.data.dailyReturns, staff.body.data.dailyReturns);
  assert.equal(store.body.data.lastSuccessfulRefresh, original.body.data.snapshotAt);
  assert.equal(loads, 2);
});

test('snapshots are isolated by store key and ignore legacy demo data', async (t) => {
  const database = openDeskDatabase(':memory:');
  t.after(() => database.close());
  const demo = createFixtureSource(() => january);
  let active = demo.context();
  let payload = demo.snapshot();
  const operations = createOperations({ database, now: () => january, source: {
    ...demo, context: () => active, snapshot: () => payload,
  } });
  const month = { month: '2027-01' };
  database.saveSnapshot(JSON.stringify(['demo', active.storeKey]), { source: active });
  const first = await operations.execute('returns', month);
  assert.equal(first.data.totalUnits, 13);

  active = { ...demo.context(), storeKey: 'another-store' };
  await assert.rejects(operations.execute('returns', month), { code: 'refresh_failed' });
  payload = { ...active, returns: [] };
  assert.equal((await operations.execute('returns', month)).data.totalUnits, 0);

  active = { ...active, storeKey: 'second-store' };
  await assert.rejects(operations.execute('returns', month), { code: 'refresh_failed' });
  active = demo.context();
  assert.deepEqual((await operations.execute('returns', month)).data, first.data);
});

test('ask handles supported questions, clarifies ambiguity, and declines writes', async (t) => {
  const request = await desk(t);
  const questions = [
    ['Where is order #1042?', 'order'],
    ['Has #1044 been fully refunded?', 'order'],
    ['Create a refund draft for order #1043.', 'draft'],
    ['Which SKUs were returned most this month?', 'returns'],
    ['How many processed units were returned last month?', 'returns'],
    ['Show me returns for 2027-01.', 'returns'],
    ['Compare orders #1042 and #1043.', 'clarification'],
    ['Show returns for this month and 2026-12.', 'clarification'],
    ['What happened to my order?', 'clarification'],
    ['Refund order #1042.', 'declined'],
    ['Refund this order #1042.', 'declined'],
    ['Cancel #1042.', 'declined'],
    ['Process a return for #1043.', 'declined'],
    ['Send a refund draft for #1043.', 'declined'],
    ['Email Jane the refund draft for #1043.', 'declined'],
  ];
  for (const [question, type] of questions) {
    const result = await request('ask', { body: { question } });
    assert.equal(result.status, 200, question);
    assert.equal(result.body.type, type, question);
  }
  assert.equal((await request('jobs/returns', { method: 'POST', browser: false, staff: false })).status, 404);
});

test('AI selects only routing and wording while payment facts, policy and reports stay in server code', async (t) => {
  const inputs = [];
  const ai = createAi({ provider: 'ollama', fetchImpl: async (url, request) => {
    const body = JSON.parse(request.body);
    const input = JSON.parse(body.messages[1].content);
    inputs.push(input);
    const choices = input.style === 'friendly' ? { style: 'friendly', greeting: 'hi', closing: 'best' } :
      { style: 'neutral', greeting: 'hello', closing: 'regards' };
    if (input.question) choices.route = input.question.includes('SKUs') ? 'returns' : 'draft';
    return Response.json({ done: true, done_reason: 'stop', message: { content: JSON.stringify(choices) } });
  } });
  const policy = 'Our team reviews refund requests on business days.';
  const request = await desk(t, { ai, refundPolicyNote: policy });
  const order = await request('order', { body: { order: '#1042' } });
  const report = await request('returns', { body: { month: '2027-01' } });
  assert.equal(order.body.data.financialStatus, 'paid');
  assert.equal(report.body.data.totalUnits, 13);
  assert.equal(order.body.ai, undefined);
  assert.equal(report.body.ai, undefined);
  assert.equal((await request('ask', { body: { question: 'Refund order #1042.' } })).body.ai.route, 'unsupported');
  assert.equal((await request('draft', { body: { order: '#1042', style: 'custom' } })).status, 400);
  assert.deepEqual(inputs, []);

  const paid = (await request('draft', { body: { order: '#1042', style: 'friendly' } })).body;
  const partial = (await request('draft', { body: { order: '#1043', style: 'friendly' } })).body;
  assert.equal(paid.data.state, 'needs_review');
  assert.match(paid.data.text, /payment was received for order #1042/);
  assert.doesNotMatch(paid.data.text, /partial refund was recorded/);
  assert.equal(partial.data.state, 'partially_refunded');
  assert.match(partial.data.text, /partial refund was recorded for order #1043/);
  assert.equal(partial.data.text.split('\n\n')[2], policy);
  assert.equal(partial.data.text.split('\n\n')[0], 'Hi there,');
  assert.equal(partial.ai.route, 'draft');
  assert.equal(partial.ai.label, 'Ollama assisted');
  assert.deepEqual(inputs, [{ style: 'friendly' }, { style: 'friendly' }]);

  const copilot = (await request('ask', { body: { question: 'Draft a friendly refund reply for order #1043.' } })).body;
  assert.equal(copilot.ai.status, 'model');
  assert.equal(copilot.ai.route, 'draft');
  assert.equal(copilot.data.state, 'partially_refunded');
  assert.ok(inputs[2].question.includes('[order]'));
  assert.ok(!inputs[2].question.includes('#1043'));

  const inferredReport = (await request('ask', { body: { question: 'Show SKUs returned in 2027-01.' } })).body;
  assert.equal(inferredReport.ai.route, 'returns');
  assert.deepEqual(inferredReport.data, report.body.data);
  assert.ok(inputs[3].question.includes('[month]'));
  assert.ok(!inputs[3].question.includes('2027-01'));
});
