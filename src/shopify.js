import { setTimeout as delay } from 'node:timers/promises';

export const shopifyApiVersion = '2026-10';
export const shopifyScanLimits = Object.freeze({ parentOrders: 500, returns: 1000, lines: 10000, pages: 1600, durationMs: 120000 });

const pageInfo = 'pageInfo { hasNextPage endCursor }';
const returnStatuses = new Set(['CANCELED', 'CLOSED', 'DECLINED', 'OPEN', 'REQUESTED']);
const returnLineTypes = new Set(['ReturnLineItem', 'UnverifiedReturnLineItem']);
const operations = {
  SumiShopContext: `query SumiShopContext {
    shop { id name myshopifyDomain ianaTimezone }
    currentAppInstallation { accessScopes { handle } }
  }`,
  SumiOrderSearch: `query SumiOrderSearch($query: String!, $first: Int!, $after: String) {
    orders(query: $query, first: $first, after: $after, sortKey: ID) { nodes { id name } ${pageInfo} }
  }`,
  SumiOrderDetails: `query SumiOrderDetails($id: ID!) {
    order(id: $id) {
      id name displayFinancialStatus displayFulfillmentStatus cancelledAt cancelReason updatedAt
      fulfillments { name displayStatus trackingInfo { company number url } }
    }
  }`,
  SumiReturnParents: `query SumiReturnParents($query: String!, $first: Int!, $after: String) {
    orders(query: $query, first: $first, after: $after, sortKey: ID) { nodes { id } ${pageInfo} }
  }`,
  SumiOrderReturns: `query SumiOrderReturns($id: ID!, $first: Int!, $after: String) {
    order(id: $id) { id returns(first: $first, after: $after) { nodes { id createdAt status } ${pageInfo} } }
  }`,
  SumiReturnLines: `query SumiReturnLines($id: ID!, $first: Int!, $after: String) {
    return(id: $id) {
      id createdAt status
      returnLineItems(first: $first, after: $after) {
        nodes { __typename id processedQuantity ... on ReturnLineItem { fulfillmentLineItem { lineItem { sku } } } }
        ${pageInfo}
      }
    }
  }`,
};
const diagnosticCodes = new Set([
  'ACCESS_DENIED', 'FORBIDDEN', 'GRAPHQL_VALIDATION_FAILED', 'INTERNAL_SERVER_ERROR',
  'MAX_COST_EXCEEDED', 'THROTTLED', 'undefinedField', 'undefinedType', 'variableMismatch',
]);

function graphqlDiagnostics(operationName, errors) {
  const queryNames = new Set(operations[operationName].match(/[_A-Za-z][_0-9A-Za-z]*/g));
  return {
    operationName,
    issues: Array.isArray(errors) ? errors.slice(0, 5).map(error => {
      const { code, fieldName } = error?.extensions ?? {};
      const path = Array.isArray(error?.path) ? error.path.filter(part => queryNames.has(part)) : [];
      return {
        code: diagnosticCodes.has(code) ? code : 'unclassified',
        ...(queryNames.has(fieldName) ? { field: fieldName } : {}),
        ...(path.length ? { path } : {}),
      };
    }) : [],
  };
}

export class ShopifyError extends Error {
  constructor(code, message, details) {
    super(message);
    this.code = code;
    this.details = details;
  }
}

export function canonicalShopDomain(value) {
  const suffix = '.myshopify.com';
  const input = typeof value === 'string' ? value.trim().toLowerCase() : '';
  const name = input.endsWith(suffix) ? input.slice(0, -suffix.length) : input;
  if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(name)) {
    throw new ShopifyError('shopify_shop_invalid', 'Set SHOPIFY_SHOP to the canonical myshopify.com hostname.');
  }
  return name + suffix;
}

function complete(condition) {
  if (!condition) throw new ShopifyError('shopify_partial_data', 'Shopify returned incomplete or inconsistent data.');
}

function isText(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function optionalText(value) {
  return value === null || typeof value === 'string';
}

function isDate(value) {
  return typeof value === 'string' && /(?:Z|[+-]\d\d:\d\d)$/i.test(value) && Number.isFinite(Date.parse(value));
}

function normalizeOrder(order) {
  complete(optionalText(order.displayFinancialStatus) && isText(order.displayFulfillmentStatus) &&
    (order.cancelledAt === null || isDate(order.cancelledAt)) && optionalText(order.cancelReason) &&
    isDate(order.updatedAt) && Array.isArray(order.fulfillments));
  const shipments = order.fulfillments.map((shipment) => {
    complete(shipment && isText(shipment.name) && optionalText(shipment.displayStatus) && Array.isArray(shipment.trackingInfo));
    const trackingInfo = shipment.trackingInfo.map((item) => {
      complete(item && optionalText(item.company) && optionalText(item.number) && optionalText(item.url));
      return { carrier: item.company, trackingNumber: item.number, url: item.url };
    });
    return {
      name: shipment.name,
      status: shipment.displayStatus?.toLowerCase() ?? null,
      carrier: trackingInfo.find(item => isText(item.carrier))?.carrier ?? null,
      trackingNumber: trackingInfo.find(item => isText(item.trackingNumber))?.trackingNumber ?? null,
      trackingLinks: trackingInfo.map(item => item.url).filter(isText),
      trackingInfo,
    };
  });
  return {
    id: order.id,
    orderName: order.name,
    financialStatus: order.displayFinancialStatus?.toLowerCase() ?? null,
    fulfillmentStatus: order.displayFulfillmentStatus.toLowerCase(),
    updatedAt: order.updatedAt,
    cancellation: { cancelled: order.cancelledAt !== null, cancelledAt: order.cancelledAt, reason: order.cancelReason?.toLowerCase() ?? null },
    shipments,
  };
}

function scanLimit(dimension, limit) {
  return new ShopifyError('shopify_scan_limit', 'Shopify data exceeded the small-store scan limit. The scan produced no new report.', { dimension, limit });
}

function scanBudget(limits, now) {
  const end = now() + limits.durationMs;
  const counts = new Map();
  return {
    remaining() {
      const time = end - now();
      if (time <= 0) throw scanLimit('durationMs', limits.durationMs);
      return time;
    },
    count(dimension, size = 1) {
      const count = (counts.get(dimension) ?? 0) + size;
      if (count > limits[dimension]) throw scanLimit(dimension, limits[dimension]);
      counts.set(dimension, count);
    },
  };
}

async function* paginate(load, budget) {
  let after = null;
  const cursors = new Set();
  do {
    budget.count('pages');
    const connection = await load(after);
    complete(Array.isArray(connection?.nodes) && typeof connection.pageInfo?.hasNextPage === 'boolean' &&
      (!after || connection.nodes.length > 0));
    const { hasNextPage, endCursor } = connection.pageInfo;
    if (hasNextPage) {
      complete(connection.nodes.length > 0 && isText(endCursor) && !cursors.has(endCursor));
      cursors.add(endCursor);
    }
    yield connection.nodes;
    after = hasNextPage ? endCursor : null;
  } while (after);
}

function retryDelay(header, payload, attempt, now) {
  const fallback = 250 * (2 ** attempt);
  const retryAfter = Number(header);
  const hinted = header && (Number.isFinite(retryAfter) ? retryAfter * 1000 : Date.parse(header) - now());
  const cost = payload?.extensions?.cost;
  const status = cost?.throttleStatus;
  const needed = (cost?.requestedQueryCost - status?.currentlyAvailable) / status?.restoreRate * 1000;
  return Math.max(fallback, Number.isFinite(hinted) ? hinted : 0, Number.isFinite(needed) ? Math.ceil(needed) : 0);
}

export function createShopifySource({ shop, clientId, clientSecret, fetchImpl = globalThis.fetch,
  now = Date.now, sleep = delay, timeoutMs = 10000, limits = shopifyScanLimits } = {}) {
  const domain = canonicalShopDomain(shop);
  if (!isText(clientId) || !isText(clientSecret)) {
    throw new ShopifyError('shopify_credentials_missing', 'Set SHOPIFY_CLIENT_ID and SHOPIFY_CLIENT_SECRET for the installed app.');
  }
  const origin = `https://${domain}`;
  let cachedToken;
  let pendingGrant;

  async function post(path, headers, body, budget) {
    const remaining = budget?.remaining() ?? Infinity;
    const controller = new AbortController();
    let timer;
    try {
      const deadline = new Promise((resolve, reject) => {
        timer = setTimeout(() => {
          reject(new ShopifyError('shopify_timeout', 'Shopify did not respond within the request timeout.'));
          controller.abort();
        }, Math.min(timeoutMs, remaining));
      });
      const request = async () => {
        const response = await fetchImpl(origin + path, { method: 'POST', redirect: 'error', headers, body, signal: controller.signal });
        if (!response.ok) {
          response.body?.cancel().catch(() => {});
          return { response, payload: null };
        }
        let payload;
        try { payload = await response.json(); } catch {
          throw new ShopifyError('shopify_invalid_response', 'Shopify returned invalid JSON.');
        }
        return { response, payload };
      };
      const result = await Promise.race([request(), deadline]);
      budget?.remaining();
      return result;
    } catch (error) {
      if (error instanceof ShopifyError) throw error;
      throw new ShopifyError('shopify_network_error', 'Could not reach Shopify. Try again.');
    } finally {
      clearTimeout(timer);
    }
  }

  async function waitToRetry(response, payload, retries, budget) {
    const wait = retryDelay(response.headers.get('retry-after'), payload, retries, now);
    if (retries >= 2 || wait > 4000 || wait >= (budget?.remaining() ?? Infinity)) {
      throw new ShopifyError('shopify_throttled', 'Shopify is throttling requests. Wait before trying again.');
    }
    await sleep(wait);
  }

  async function grant(budget) {
    const body = new URLSearchParams({ grant_type: 'client_credentials', client_id: clientId, client_secret: clientSecret });
    for (let retries = 0; ; retries++) {
      const { response, payload } = await post('/admin/oauth/access_token', { 'Content-Type': 'application/x-www-form-urlencoded' }, body, budget);
      if (response.status === 429) {
        await waitToRetry(response, null, retries, budget);
        continue;
      }
      if (!response.ok) throw new ShopifyError('shopify_token_failed', 'Shopify rejected the client credentials grant. Check the installed app and organization.');
      if (!isText(payload?.access_token) || !Number.isSafeInteger(payload.expires_in * 1000) ||
          !Number.isInteger(payload.expires_in) || payload.expires_in <= 0) {
        throw new ShopifyError('shopify_token_invalid', 'Shopify did not provide a usable expiring access token.');
      }
      const ttl = payload.expires_in * 1000;
      cachedToken = { value: payload.access_token, renewAt: now() + ttl - Math.min(60000, ttl / 10) };
      return cachedToken;
    }
  }

  function accessToken(budget) {
    if (cachedToken && cachedToken.renewAt > now()) return cachedToken;
    pendingGrant ??= grant(budget).finally(() => { pendingGrant = null; });
    return pendingGrant;
  }

  async function graphql(operationName, variables, budget) {
    let renewed = false;
    let retries = 0;
    while (true) {
      const token = await accessToken(budget);
      const { response, payload } = await post(`/admin/api/${shopifyApiVersion}/graphql.json`, {
        'Content-Type': 'application/json', 'X-Shopify-Access-Token': token.value, 'Shopify-Search-Query-Debug': '1',
      }, JSON.stringify({ operationName, query: operations[operationName], variables }), budget);
      const version = response.headers.get('x-shopify-api-version');
      if ((response.ok || version) && version !== shopifyApiVersion) {
        throw new ShopifyError('shopify_api_version', `Shopify must serve Admin API ${shopifyApiVersion}. Check the API version before trying again.`,
          { operationName });
      }
      if (response.status === 401 && !renewed) {
        if (cachedToken === token) cachedToken = null;
        renewed = true;
        continue;
      }
      const errors = payload?.errors;
      const throttled = Array.isArray(errors) && errors.length && errors.every(error => error?.extensions?.code === 'THROTTLED');
      if (response.status === 429 || (throttled && payload.data == null)) {
        await waitToRetry(response, payload, retries++, budget);
        continue;
      }
      if (!response.ok) throw new ShopifyError('shopify_http_error', 'Shopify rejected the Admin API request. Check the app installation and scopes.',
        { operationName, httpStatus: response.status });
      if (errors && (!Array.isArray(errors) || errors.length)) {
        throw new ShopifyError('shopify_graphql_error', 'Shopify reported a GraphQL error. Any partial data was discarded.',
          graphqlDiagnostics(operationName, errors));
      }
      if (payload?.extensions?.search?.some(search => search?.warnings?.length)) {
        throw new ShopifyError('shopify_search_warning', 'Shopify reported a search-filter warning. The results were discarded.', { operationName });
      }
      complete(payload?.data && typeof payload.data === 'object' && !Array.isArray(payload.data));
      return payload.data;
    }
  }

  async function context(budget) {
    const data = await graphql('SumiShopContext', {}, budget);
    const shopDetails = data.shop;
    const scopes = data.currentAppInstallation?.accessScopes;
    complete(isText(shopDetails?.id) && isText(shopDetails.name) && isText(shopDetails.ianaTimezone) &&
      isText(shopDetails.myshopifyDomain) && Array.isArray(scopes) && scopes.every(scope => isText(scope?.handle)));
    if (shopDetails.myshopifyDomain.toLowerCase() !== domain) {
      throw new ShopifyError('shopify_shop_mismatch', 'Shopify returned a different canonical shop. Verify SHOPIFY_SHOP.');
    }
    try { new Intl.DateTimeFormat('en', { timeZone: shopDetails.ianaTimezone }); } catch {
      throw new ShopifyError('shopify_timezone_invalid', 'Shopify did not supply a valid store timezone.');
    }
    const accessScopes = [...new Set(scopes.map(scope => scope.handle))].sort();
    const missing = ['read_orders', 'read_returns'].filter(scope => !accessScopes.includes(scope));
    if (missing.length) throw new ShopifyError('shopify_scopes_missing', `The Shopify app is missing ${missing.join(' and ')}.`,
      { operationName: 'SumiShopContext', missing });
    const readAllOrders = accessScopes.includes('read_all_orders');
    return {
      mode: 'live', storeKey: shopDetails.id, shopName: shopDetails.name, shopDomain: domain, timezone: shopDetails.ianaTimezone,
      accessScopes, orderHistory: { readAllOrders, parentOrderWindowDays: readAllOrders ? null : 60 }, scanLimits: { ...limits },
    };
  }

  async function lookup(name) {
    if (!isText(name) || name.length > 81 || /[\u0000-\u001f\u007f]/.test(name)) {
      throw new ShopifyError('shopify_order_invalid', 'Use one exact order name.');
    }
    const budget = scanBudget({ pages: 25, durationMs: 30000 }, now);
    const query = `name:"${name.replace(/[\\":()]/g, '\\$&')}"`;
    const matched = new Set();
    for await (const nodes of paginate(async after => (await graphql('SumiOrderSearch', { query, first: 50, after }, budget)).orders, budget)) {
      for (const node of nodes) {
        complete(isText(node?.id) && isText(node.name));
        if (node.name === name) matched.add(node.id);
      }
    }
    if (matched.size === 0) return null;
    if (matched.size > 1) throw new ShopifyError('shopify_order_ambiguous', 'Shopify returned more than one order with the exact name.');
    const [id] = matched;
    const { order } = await graphql('SumiOrderDetails', { id }, budget);
    complete(order?.id === id && order.name === name);
    return normalizeOrder(order);
  }

  async function snapshot() {
    const budget = scanBudget(limits, now);
    const store = await context(budget);
    const parentIds = new Set();
    const returns = new Map();
    const lines = new Map();
    const query = '-return_status:no_return';

    for await (const parents of paginate(async after => (await graphql('SumiReturnParents', { query, first: 50, after }, budget)).orders, budget)) {
      budget.count('parentOrders', parents.length);
      for (const parent of parents) {
        complete(isText(parent?.id) && !parentIds.has(parent.id));
        parentIds.add(parent.id);
        const loadReturns = async after => {
          const { order } = await graphql('SumiOrderReturns', { id: parent.id, first: 50, after }, budget);
          complete(order?.id === parent.id);
          return order.returns;
        };
        for await (const nodes of paginate(loadReturns, budget)) {
          budget.count('returns', nodes.length);
          for (const record of nodes) {
            complete(isText(record?.id) && returnStatuses.has(record.status) && isDate(record.createdAt) && !returns.has(record.id));
            returns.set(record.id, { status: record.status, createdAt: record.createdAt, lines: [] });
          }
        }
      }
    }

    for (const [id, record] of returns) {
      if (record.status !== 'OPEN' && record.status !== 'CLOSED') continue;
      const loadLines = async after => {
        const data = await graphql('SumiReturnLines', { id, first: 50, after }, budget);
        const current = data.return;
        complete(current?.id === id && current.status === record.status && current.createdAt === record.createdAt);
        return current.returnLineItems;
      };
      for await (const nodes of paginate(loadLines, budget)) {
        budget.count('lines', nodes.length);
        for (const node of nodes) {
          complete(isText(node?.id) && returnLineTypes.has(node.__typename) && Number.isSafeInteger(node.processedQuantity) && node.processedQuantity >= 0);
          const sku = node.__typename === 'ReturnLineItem' ? node.fulfillmentLineItem?.lineItem?.sku : null;
          complete(optionalText(sku));
          const line = { id: node.id, sku, processedQuantity: node.processedQuantity };
          const prior = lines.get(line.id);
          if (prior) {
            complete(prior.returnId === id && prior.line.sku === sku && prior.line.processedQuantity === line.processedQuantity);
            continue;
          }
          lines.set(line.id, { returnId: id, line });
          record.lines.push(line);
        }
      }
    }
    const current = await context(budget);
    if (current.storeKey !== store.storeKey || current.timezone !== store.timezone ||
        current.orderHistory.readAllOrders !== store.orderHistory.readAllOrders) {
      throw new ShopifyError('shopify_scope_changed', 'Shopify store context changed during the refresh. Try again.');
    }
    return { ...current, returns: [...returns.values()] };
  }

  return { context: () => context(), lookup, snapshot };
}
