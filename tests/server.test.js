import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm, rmdir } from 'node:fs/promises';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { openDeskDatabase } from '../src/db.js';
import { createOperations } from '../src/operations.js';
import { createFlowxyServer } from '../src/server.js';
import { manageStaff } from '../src/staff.js';
import { createFixtureSource } from './fixtures/shop.js';

async function startServer(t, { filename = ':memory:', now, publicOrigin, assistantToken } = {}) {
  const database = openDeskDatabase(filename);
  const server = createFlowxyServer({ database, now, publicOrigin, assistantToken,
    operations: createOperations({ database, now, source: createFixtureSource(now) }) });
  let closed = false;
  async function close() {
    if (closed) return;
    closed = true;
    try {
      await server[Symbol.asyncDispose]();
    } finally {
      database.close();
    }
  }
  t.after(close);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return { database, close, origin: `http://127.0.0.1:${server.address().port}` };
}

async function login(origin, username, password, requestOrigin = origin) {
  const headers = { 'Content-Type': 'application/json' };
  if (requestOrigin !== null) headers.Origin = requestOrigin;
  const response = await fetch(`${origin}/api/login`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ username, password }),
  });
  const setCookie = response.headers.get('set-cookie');
  return {
    status: response.status,
    body: await response.json(),
    setCookie,
    cookie: setCookie?.split(';', 1)[0],
    retryAfter: response.headers.get('retry-after'),
  };
}

function me(origin, cookie) {
  return fetch(`${origin}/api/me`, { headers: cookie ? { Cookie: cookie } : {} });
}

test('serves the English sign-in page and only known static paths', async (t) => {
  const { origin } = await startServer(t);

  const page = await fetch(`${origin}/`);
  assert.equal(page.status, 200);
  assert.match(page.headers.get('content-type'), /^text\/html\b/);

  const html = await page.text();
  assert.match(html, /<html lang="en">/);
  assert.match(html, /<title>Sign in \| Flowxy<\/title>/);
  assert.match(html, /method="post" action="\/api\/login"/);
  assert.match(html, /<label for="username">Username<\/label>/);
  assert.match(html, /<label for="password">Password<\/label>/);
  assert.match(html, /<button class="primary sign-in-submit" type="submit" disabled>Sign in<\/button>/);

  const assets = [
    ['/style.css', /^text\/css\b/],
    ['/ui.js', /^text\/javascript\b/],
  ];
  for (const [path, contentType] of assets) {
    assert.ok(html.includes(`"${path}"`));
    const asset = await fetch(`${origin}${path}`);
    assert.equal(asset.status, 200);
    assert.match(asset.headers.get('content-type'), contentType);
    assert.ok((await asset.text()).length > 0);
  }
  const existingFont = await fetch(`${origin}/inter.woff2`);
  assert.equal(existingFont.status, 200);
  assert.equal(existingFont.headers.get('content-type'), 'font/woff2');
  await existingFont.arrayBuffer();
  for (const font of ['space-grotesk-latin-600-normal', 'ibm-plex-sans-latin-400-normal', 'ibm-plex-sans-latin-500-normal',
    'ibm-plex-sans-latin-600-normal', 'ibm-plex-mono-latin-400-normal']) {
    const asset = await fetch(`${origin}/fonts/${font}.woff2`);
    assert.equal(asset.status, 200);
    assert.equal(asset.headers.get('content-type'), 'font/woff2');
    assert.equal(Buffer.from(await asset.arrayBuffer()).toString('ascii', 0, 4), 'wOF2');
  }

  const unknown = await fetch(`${origin}/package.json`);
  assert.equal(unknown.status, 404);
  assert.equal(await unknown.text(), 'Not found\n');
});

test('sign-in, private routes, same-origin POSTs, logout and expiration', async (t) => {
  let time = Date.UTC(2026, 11, 12);
  const { origin, database } = await startServer(t, { now: () => time });
  const staff = await manageStaff(database, 'create', 'Desk.User');

  assert.equal((await me(origin)).status, 401);
  function logout(cookie, requestOrigin = origin) {
    const headers = { Origin: requestOrigin };
    if (cookie) headers.Cookie = cookie;
    return fetch(`${origin}/api/logout`, { method: 'POST', headers });
  }
  assert.equal((await logout()).status, 401);
  assert.equal((await login(origin, 'Desk.User', staff.password, null)).status, 403);
  assert.equal((await login(origin, 'Desk.User', staff.password, 'http://127.0.0.1:1')).status, 403);

  const invalid = await login(origin, 'Desk.User', `${staff.password}x`);
  assert.equal(invalid.status, 401);
  assert.equal(invalid.setCookie, null);
  const unknown = await login(origin, 'unknown', staff.password);
  assert.equal(unknown.status, 401);
  assert.deepEqual(unknown.body, invalid.body);

  const signedIn = await login(origin, 'Desk.User', staff.password);
  assert.equal(signedIn.status, 200);
  assert.deepEqual(signedIn.body, { username: 'desk.user' });
  assert.match(signedIn.setCookie, /^sumi_session=[A-Za-z0-9_-]{43};/);
  assert.match(signedIn.setCookie, /; Path=\/; HttpOnly; SameSite=Strict; Max-Age=28800$/);
  const sessionResponse = await me(origin, signedIn.cookie);
  assert.equal(sessionResponse.status, 200);
  assert.equal(sessionResponse.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await sessionResponse.json(), { username: 'desk.user' });

  assert.equal((await logout(signedIn.cookie, 'http://127.0.0.1:1')).status, 403);
  assert.equal((await me(origin, signedIn.cookie)).status, 200);
  const signedOut = await logout(signedIn.cookie);
  assert.equal(signedOut.status, 204);
  assert.match(signedOut.headers.get('set-cookie'), /^sumi_session=; .*Max-Age=0$/);
  assert.equal((await me(origin, signedIn.cookie)).status, 401);

  const expiring = await login(origin, 'Desk.User', staff.password);
  assert.equal(expiring.status, 200);
  time += 8 * 60 * 60 * 1000;
  assert.equal((await me(origin, expiring.cookie)).status, 401);
});

test('staff can choose and change a private password', async t => {
  const { database, origin } = await startServer(t);
  const password = 'test-only initial phrase';
  await assert.rejects(manageStaff(database, 'create', 'installer', 'short'), /12 to 256/);
  await manageStaff(database, 'create', 'installer', password);
  const signedIn = await login(origin, 'installer', password);
  assert.equal(signedIn.status, 200);
  const replacement = 'test-only replacement phrase';
  await manageStaff(database, 'reset', 'installer', replacement);
  assert.equal((await me(origin, signedIn.cookie)).status, 401);
  assert.equal((await login(origin, 'installer', password)).status, 401);
  assert.equal((await login(origin, 'installer', replacement)).status, 200);
});

test('hosted Flowxy checks its public HTTPS origin and accepts authorized remote jobs', async t => {
  const publicOrigin = 'https://flowxy.example.com';
  const assistantToken = 'isolated-assistant-token-for-https-tests';
  const { database, origin } = await startServer(t, { publicOrigin, assistantToken });
  const { username, password } = await manageStaff(database, 'create', 'hosted-user');
  const host = 'flowxy.example.com';
  const viaProxy = (path, { method = 'GET', body, headers = {} } = {}) => new Promise((resolve, reject) => {
    const outgoing = request(`${origin}${path}`, { method, headers: { Host: host, ...headers } }, incoming => {
      const chunks = [];
      incoming.on('data', chunk => chunks.push(chunk));
      incoming.on('error', reject);
      incoming.on('end', () => resolve(new Response(incoming.statusCode === 204 ? null : Buffer.concat(chunks), {
        status: incoming.statusCode, headers: incoming.headers,
      })));
    });
    outgoing.on('error', reject);
    outgoing.end(body);
  });
  const post = (path, body, headers) => viaProxy(path, {
    method: 'POST', body: JSON.stringify(body), headers: { 'Content-Type': 'application/json', ...headers },
  });

  const wrongHost = await fetch(origin, { headers: { 'X-Forwarded-Host': host, 'X-Forwarded-Proto': 'https' } });
  assert.equal(wrongHost.status, 403);
  assert.equal((await wrongHost.json()).code, 'invalid_host');
  assert.equal((await viaProxy('/')).status, 200);

  const credentials = { username, password };
  const wrongOrigin = await post('/api/login', credentials, { Origin: `http://${host}`, 'X-Forwarded-Proto': 'https' });
  assert.equal((await wrongOrigin.json()).code, 'invalid_origin');
  const signedIn = await post('/api/login', credentials, { Origin: publicOrigin });
  assert.equal(signedIn.status, 200);
  const cookie = signedIn.headers.get('set-cookie');
  assert.match(cookie, /^__Host-flowxy_session=[A-Za-z0-9_-]{43};/);
  assert.match(cookie, /; Secure\b/);
  const session = cookie.split(';', 1)[0];
  const legacy = session.replace('__Host-flowxy_session=', 'sumi_session=');
  assert.equal((await viaProxy('/api/me', { headers: { Cookie: legacy } })).status, 401);
  assert.equal((await viaProxy('/api/me', { headers: { Cookie: session } })).status, 200);
  const signedOut = await post('/api/logout', {}, { Origin: publicOrigin, Cookie: session });
  assert.equal(signedOut.status, 204);
  assert.match(signedOut.headers.get('set-cookie'), /Max-Age=0; Secure\b/);

  const question = { question: 'Which SKUs had the most processed returns this month?' };
  const authorization = `Bearer ${assistantToken}`;
  assert.equal((await post('/api/jobs/ask', question)).status, 401);
  const blocked = await post('/api/jobs/ask', question, { Authorization: authorization, Origin: 'https://unrelated.example.com' });
  assert.equal((await blocked.json()).code, 'invalid_origin');
  const job = await post('/api/jobs/ask', question, { Authorization: authorization });
  assert.equal(job.status, 200);
  assert.equal((await job.json()).type, 'returns');
});

test('login throttling limits repeated failures without blocking other staff accounts', async (t) => {
  let time = Date.UTC(2026, 11, 12);
  const { origin, database } = await startServer(t, { now: () => time });
  const staff = await manageStaff(database, 'create', 'operator');
  const other = await manageStaff(database, 'create', 'second-operator');

  const attempts = await Promise.all(Array.from({ length: 6 }, (_, index) => (
    login(origin, `missing-${index}`, staff.password)
  )));
  assert.deepEqual(attempts.map(({ status }) => status).sort(), [401, 401, 401, 401, 401, 429]);
  assert.equal((await login(origin, 'another-unknown', staff.password)).status, 429);
  assert.equal((await login(origin, staff.username, staff.password)).status, 200);

  const forAccount = await Promise.all(Array.from({ length: 5 }, () => login(origin, 'OPERATOR', 'wrong-password')));
  assert.ok(forAccount.every(({ status }) => status === 401));
  const blocked = await login(origin, staff.username, staff.password);
  assert.equal(blocked.status, 429);
  assert.equal(blocked.retryAfter, '300');
  assert.equal((await login(origin, other.username, other.password)).status, 200);

  time += 5 * 60 * 1000;
  assert.equal((await login(origin, staff.username, staff.password)).status, 200);
});

test('accounts persist and sessions are revoked on restart, reset, and removal', async (t) => {
  const folder = await mkdtemp(join(tmpdir(), 'sumi-staff-test-'));
  const filename = join(folder, 'desk.sqlite');
  const servers = [];
  try {
    const first = await startServer(t, { filename });
    servers.push(first);
    const staff = await manageStaff(first.database, 'create', 'operator');
    await assert.rejects(manageStaff(first.database, 'create', 'OPERATOR'), /already exists/);
    const other = await manageStaff(first.database, 'create', 'second-operator');
    const original = first.database.getStaff(staff.username);
    assert.equal(original.salt.length, 16);
    assert.equal(original.digest.length, 64);
    assert.ok(!Buffer.from(original.salt).equals(first.database.getStaff(other.username).salt));
    const oldSession = await login(first.origin, staff.username, staff.password);
    assert.equal(oldSession.status, 200);
    await first.close();

    const restarted = await startServer(t, { filename });
    servers.push(restarted);
    assert.equal((await me(restarted.origin, oldSession.cookie)).status, 401);
    const session = await login(restarted.origin, staff.username, staff.password);
    assert.equal(session.status, 200);

    const operatorDatabase = openDeskDatabase(filename);
    try {
      const reset = await manageStaff(operatorDatabase, 'reset', staff.username);
      assert.ok(staff.password !== reset.password);
      assert.ok(!Buffer.from(original.salt).equals(operatorDatabase.getStaff(staff.username).salt));
      assert.equal((await me(restarted.origin, session.cookie)).status, 401);
      assert.equal((await login(restarted.origin, staff.username, staff.password)).status, 401);
      const replacement = await login(restarted.origin, reset.username, reset.password);
      assert.equal(replacement.status, 200);

      await manageStaff(operatorDatabase, 'remove', staff.username);
      assert.equal((await me(restarted.origin, replacement.cookie)).status, 401);
      assert.equal((await login(restarted.origin, reset.username, reset.password)).status, 401);
      assert.equal((await login(restarted.origin, other.username, other.password)).status, 200);
    } finally {
      operatorDatabase.close();
    }
  } finally {
    for (const server of servers) await server.close();
    await rm(filename, { force: true });
    await rmdir(folder);
  }
});
