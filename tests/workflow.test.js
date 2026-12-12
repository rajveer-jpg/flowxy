import { createOperations } from '../src/operations.js';
import { createFixtureSource } from './fixtures/shop.js';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { openDeskDatabase } from '../src/db.js';
import { createFlowxyServer } from '../src/server.js';

const workflow = JSON.parse(await readFile(new URL('../workflows/nightly-returns.json', import.meta.url), 'utf8'));
const http = workflow.nodes.find(node => node.type === 'n8n-nodes-base.httpRequest');

test('inactive nightly workflow and manual trigger share one credential-free HTTP Request configuration', () => {
  assert.equal(workflow.active, false);
  assert.equal(workflow.settings.timezone, 'Etc/UTC');
  assert.equal(workflow.nodes.length, 3);
  for (const type of ['manualTrigger', 'scheduleTrigger']) {
    const trigger = workflow.nodes.find(node => node.type === 'n8n-nodes-base.' + type);
    assert.deepEqual(workflow.connections[trigger.name].main, [[{ node: http.name, type: 'main', index: 0 }]]);
    if (type === 'scheduleTrigger') assert.deepEqual(trigger.parameters.rule.interval,
      [{ field: 'days', daysInterval: 1, triggerAtHour: 2, triggerAtMinute: 0 }]);
  }
  assert.ok(workflow.nodes.every(node => !Object.hasOwn(node, 'credentials')));
  assert.deepEqual(http.parameters, {
    method: 'POST', url: 'https://flowxy.example.com/api/jobs/returns',
    authentication: 'genericCredentialType', genericAuthType: 'httpHeaderAuth',
    options: { timeout: 240000, redirect: { redirect: { followRedirects: false } } },
  });
  assert.equal(http.retryOnFail, true);
  assert.equal(http.maxTries, 2);
});

test('assistant workflow uses its own credential and declines requests to write', async t => {
  const assistant = JSON.parse(await readFile(new URL('../workflows/assistant.json', import.meta.url), 'utf8'));
  const node = assistant.nodes.find(item => item.name === 'Ask Flowxy');
  assert.equal(assistant.active, false);
  assert.equal(assistant.settings.saveDataSuccessExecution, 'none');
  assert.ok(assistant.nodes.every(item => !Object.hasOwn(item, 'credentials')));
  const database = openDeskDatabase(':memory:');
  const assistantToken = randomBytes(32).toString('hex');
  const syncToken = randomBytes(32).toString('hex');
  const server = createFlowxyServer({ database, syncToken, assistantToken,
    operations: createOperations({ database, source: createFixtureSource() }) });
  t.after(async () => {
    try { await server[Symbol.asyncDispose](); } finally { database.close(); }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const templateUrl = new URL(node.parameters.url);
  assert.equal(templateUrl.href, 'https://flowxy.example.com/api/jobs/ask');
  const url = new URL(templateUrl.pathname, `http://127.0.0.1:${server.address().port}`);
  const request = (question, bearer, endpoint = url) => fetch(endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(bearer ? { Authorization: `Bearer ${bearer}` } : {}) },
    body: JSON.stringify({ question }),
  });
  for (const bearer of [undefined, syncToken]) {
    const response = await request('Most returned SKUs this month', bearer);
    assert.equal(response.status, 401);
    await response.json();
  }
  const refresh = await request('', assistantToken, new URL('/api/jobs/returns', url));
  assert.equal(refresh.status, 401);
  await refresh.json();
  const report = await request('Most returned SKUs this month', assistantToken);
  assert.equal(report.status, 200);
  assert.equal((await report.json()).type, 'returns');
  const write = await request('Refund order #1042', assistantToken);
  assert.equal(write.status, 200);
  assert.equal((await write.json()).type, 'declined');
});

test('nightly HTTP client gets 401 for missing and wrong bearer, then 200 and a saved snapshot', async t => {
  const database = openDeskDatabase(':memory:');
  const secret = randomBytes(32).toString('hex');
  const key = JSON.stringify(['live', 'fixture-shop']);
  const server = createFlowxyServer({ database, syncToken: secret, operations: createOperations({ database, source: createFixtureSource() }) });
  t.after(async () => {
    try { await server[Symbol.asyncDispose](); } finally { database.close(); }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const url = new URL(new URL(http.parameters.url).pathname, `http://127.0.0.1:${server.address().port}`);
  for (const bearer of [null, randomBytes(32).toString('hex'), secret]) {
    const response = await fetch(url, { method: http.parameters.method, redirect: 'error',
      headers: bearer ? { Authorization: 'Bearer ' + bearer } : {}, signal: AbortSignal.timeout(5000) });
    const body = await response.json();
    if (bearer === secret) {
      assert.equal(response.status, 200);
      assert.equal(body.type, 'refresh');
      assert.equal(body.source.mode, 'live');
      assert.equal(body.data.months.length, 2);
      assert.equal(database.getSnapshot(key).timestamp, body.data.snapshotAt);
    } else {
      assert.equal(response.status, 401);
      assert.equal(response.headers.get('www-authenticate'), 'Bearer');
      assert.equal(body.code, 'invalid_bearer');
      assert.equal(database.getSnapshot(key), null);
    }
  }
});
