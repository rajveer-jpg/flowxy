import { createHash, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { OperationsError } from './operations.js';
import { createStaffAuth, readSessionToken, sessionCookie } from './staff.js';

const staticFiles = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/style.css', ['style.css', 'text/css; charset=utf-8']],
  ['/ui.js', ['ui.js', 'text/javascript; charset=utf-8']],
  ['/inter.woff2', ['inter.woff2', 'font/woff2']],
  ['/fonts/space-grotesk-latin-600-normal.woff2', ['fonts/space-grotesk-latin-600-normal.woff2', 'font/woff2']],
  ['/fonts/ibm-plex-sans-latin-400-normal.woff2', ['fonts/ibm-plex-sans-latin-400-normal.woff2', 'font/woff2']],
  ['/fonts/ibm-plex-sans-latin-500-normal.woff2', ['fonts/ibm-plex-sans-latin-500-normal.woff2', 'font/woff2']],
  ['/fonts/ibm-plex-sans-latin-600-normal.woff2', ['fonts/ibm-plex-sans-latin-600-normal.woff2', 'font/woff2']],
  ['/fonts/ibm-plex-mono-latin-400-normal.woff2', ['fonts/ibm-plex-mono-latin-400-normal.woff2', 'font/woff2']],
]);

const maxJsonBody = 4096;

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function sendJson(response, status, body, headers) {
  response.writeHead(status, {
    'Cache-Control': 'no-store',
    'Content-Type': 'application/json; charset=utf-8',
    ...headers,
  });
  response.end(JSON.stringify(body));
}

async function readJson(request, bodyOptional = false) {
  if (bodyOptional && !(Number(request.headers['content-length']) > 0) && !request.headers['transfer-encoding']) return {};
  const type = request.headers['content-type']?.split(';', 1)[0].trim().toLowerCase();
  if (type !== 'application/json') throw new HttpError(415, 'Send the request as application/json.');
  if (Number(request.headers['content-length']) > maxJsonBody) {
    throw new HttpError(413, 'The JSON request is too large.');
  }

  const chunks = [];
  let totalBytes = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    totalBytes += chunk.length;
    if (totalBytes > maxJsonBody) throw new HttpError(413, 'The JSON request is too large.');
    chunks.push(chunk);
  }

  let body;
  try {
    body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new HttpError(400, 'The request body is invalid JSON.');
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new HttpError(400, 'Send a JSON object.');
  return body;
}

async function readLogin(request) {
  const body = await readJson(request);
  if (typeof body.username !== 'string' || body.username.length < 1 || body.username.length > 64 ||
      typeof body.password !== 'string' || body.password.length < 1 || body.password.length > 256) {
    throw new HttpError(400, 'Enter a username and password.');
  }
  return body;
}

function serveStatic(request, response, asset) {
  const isHead = request.method === 'HEAD';

  if (!asset) {
    response.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    response.end(isHead ? undefined : 'Not found\n');
    return;
  }

  if (request.method !== 'GET' && !isHead) {
    response.writeHead(405, {
      Allow: 'GET, HEAD',
      'Content-Type': 'text/plain; charset=utf-8',
    });
    response.end('Method not allowed\n');
    return;
  }

  response.writeHead(200, {
    'Content-Type': asset.contentType,
    'Content-Length': asset.body.length,
  });
  response.end(isHead ? undefined : asset.body);
}

function machineVerifier(token, setting) {
  if (!token) return null;
  if (!/^[!-~]{32,}$/.test(token)) throw new Error(`${setting} must be at least 32 printable ASCII characters without spaces.`);
  const digest = value => createHash('sha256').update(value).digest();
  const expected = digest(token);
  return (header) => {
    const presented = /^Bearer ([!-~]+)$/i.exec(header ?? '')?.[1];
    return Boolean(presented && timingSafeEqual(digest(presented), expected));
  };
}

function parsePublicOrigin(value) {
  if (!value) return null;
  const origin = URL.parse(value);
  if (origin?.protocol !== 'https:' || origin.username || origin.password || origin.href !== `${origin.origin}/`) {
    throw new Error('PUBLIC_ORIGIN must be an HTTPS origin such as https://flowxy.example.com.');
  }
  return origin;
}

export function createFlowxyServer({
  database,
  now = Date.now,
  operations,
  syncToken = '',
  assistantToken = '',
  publicOrigin = '',
}) {
  const hostedOrigin = parsePublicOrigin(publicOrigin);
  const cookieOptions = { secure: Boolean(hostedOrigin) };
  if (syncToken && syncToken === assistantToken) throw new Error('Use different tokens for returns and assistant jobs.');
  const verifyReturns = machineVerifier(syncToken, 'SYNC_TOKEN');
  const verifyAssistant = machineVerifier(assistantToken, 'ASSISTANT_TOKEN');
  function apiError(response, status, code, error, { source = null, details, headers } = {}) {
    sendJson(response, status, { type: 'error', code, error, source, timestamp: new Date(now()).toISOString(), details }, headers);
  }
  const publicDirectory = new URL('../public/', import.meta.url);
  const assets = new Map();

  for (const [path, [filename, contentType]] of staticFiles) {
    const body = readFileSync(new URL(filename, publicDirectory));
    assets.set(path, { body, contentType });
  }

  const auth = createStaffAuth(database, now);
  const apiRoutes = new Map([
    ['/api/login', {
      method: 'POST',
      public: true,
      async handle(request, response, token) {
        const { username, password } = await readLogin(request);
        const result = await auth.login(username, password, token);
        if (result.retryAfter) {
          return sendJson(response, 429, { error: 'Too many login attempts. Try again in a few minutes.' }, {
            'Retry-After': result.retryAfter,
          });
        }
        if (!result.token) return sendJson(response, 401, { error: 'Invalid username or password.' });
        sendJson(response, 200, { username: result.username }, { 'Set-Cookie': sessionCookie(result.token, cookieOptions) });
      },
    }],
    ['/api/me', {
      method: 'GET',
      handle(request, response, token, username) {
        sendJson(response, 200, { username });
      },
    }],
    ['/api/logout', {
      method: 'POST',
      handle(request, response, token) {
        auth.logout(token);
        sendJson(response, 204, undefined, { 'Set-Cookie': sessionCookie('', cookieOptions) });
      },
    }],
  ]);

  for (const operation of ['order', 'draft', 'returns', 'refresh', 'ask', 'store']) {
    const method = operation === 'store' ? 'GET' : 'POST';
    apiRoutes.set(`/api/${operation}`, {
      method,
      async handle(request, response) {
        const body = method === 'POST' ? await readJson(request) : undefined;
        sendJson(response, 200, await operations.execute(operation, body));
      },
    });
  }
  apiRoutes.set('/api/jobs/returns', {
    method: 'POST',
    machine: { verify: verifyReturns, name: 'returns' },
    async handle(request, response) {
      await readJson(request, true);
      sendJson(response, 200, await operations.execute('refresh'));
    },
  });
  apiRoutes.set('/api/jobs/ask', {
    method: 'POST',
    machine: { verify: verifyAssistant, name: 'assistant' },
    async handle(request, response) {
      sendJson(response, 200, await operations.execute('ask', await readJson(request)));
    },
  });

  return createServer(async (request, response) => {
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader('Content-Security-Policy', "default-src 'self'; base-uri 'none'; object-src 'none'; frame-ancestors 'none'; form-action 'self'");
    response.setHeader('Referrer-Policy', 'no-referrer');
    response.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    const origin = hostedOrigin ?? new URL(`http://127.0.0.1:${request.socket.localPort}`);
    if (request.headers.host !== origin.host) {
      return apiError(response, 403, 'invalid_host', 'Use the configured Flowxy address.');
    }
    const [path] = request.url.split('?', 1);
    const route = apiRoutes.get(path);
    const isOriginRequired = !route?.machine || request.headers.origin !== undefined;
    if (request.method === 'POST' && isOriginRequired && request.headers.origin !== origin.origin) {
      return apiError(response, 403, 'invalid_origin', 'Browser POST requests must come from the desk origin.');
    }
    if (!route) return serveStatic(request, response, assets.get(path));

    try {
      if (route.machine && !route.machine.verify) {
        return apiError(response, 404, 'job_disabled', `The ${route.machine.name} job endpoint is disabled.`);
      }
      if (request.method !== route.method) {
        return apiError(response, 405, 'invalid_method', 'Method not allowed.', { headers: { Allow: route.method } });
      }
      if (route.machine) {
        if (!route.machine.verify(request.headers.authorization)) {
          return apiError(response, 401, 'invalid_bearer', `A valid ${route.machine.name} job bearer token is required.`, {
            headers: { 'WWW-Authenticate': 'Bearer' },
          });
        }
        return await route.handle(request, response);
      }
      const token = readSessionToken(request.headers.cookie, cookieOptions);
      const username = route.public ? null : auth.authorize(token);
      if (!route.public && !username) return apiError(response, 401, 'sign_in_required', 'Sign in to continue.');
      await route.handle(request, response, token, username);
    } catch (error) {
      if (response.destroyed) return;
      if (response.headersSent) return response.destroy();
      if (error instanceof HttpError || error instanceof OperationsError) {
        request.resume();
        return apiError(response, error.status, error.code ?? 'invalid_request', error.message, error);
      }
      console.error('Flowxy could not handle an HTTP request.');
      apiError(response, 500, 'internal_error', 'The desk could not complete the request.');
    }
  });
}
