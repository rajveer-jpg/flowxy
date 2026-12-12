import { createAi, isDraftStyle, rulesSelection } from './ai.js';
import { aggregateReturns, filterReturns, resolveReportMonth, returnsMinuteMs } from './returns.js';
import { ShopifyError } from './shopify.js';

export class OperationsError extends Error {
  constructor(status, code, message, details) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export function exactOrderName(value) {
  if (typeof value !== 'string') return null;
  const name = value.trim();
  if (!/^#?[A-Za-z0-9][A-Za-z0-9._/-]{0,79}$/.test(name)) return null;
  return /^\d+$/.test(name) ? `#${name}` : name;
}

function text(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function date(value) {
  return typeof value === 'string' && Number.isFinite(Date.parse(value)) ? value : null;
}

function trackingLinks(values) {
  if (!Array.isArray(values)) return [];
  return [...new Set(values.filter((value) => {
    if (typeof value !== 'string') return false;
    const url = URL.parse(value);
    return url?.protocol === 'https:' && !url.username && !url.password;
  }))];
}

function orderDetails(order) {
  const cancelledAt = date(order.cancellation?.cancelledAt);
  const cancelled = cancelledAt ? true : (typeof order.cancellation?.cancelled === 'boolean' ? order.cancellation.cancelled : null);
  const details = {
    id: text(order.id),
    orderName: order.orderName,
    financialStatus: text(order.financialStatus),
    fulfillmentStatus: text(order.fulfillmentStatus),
    updatedAt: date(order.updatedAt),
    cancellation: { cancelled, cancelledAt, reason: text(order.cancellation?.reason) },
    shipments: Array.isArray(order.shipments) ? order.shipments.map(shipment => ({
      ...(text(shipment?.name) ? { name: text(shipment.name) } : {}),
      status: text(shipment?.status),
      carrier: text(shipment?.carrier),
      trackingNumber: text(shipment?.trackingNumber),
      trackingLinks: trackingLinks(shipment?.trackingLinks),
      ...(Array.isArray(shipment?.trackingInfo) ? { trackingInfo: shipment.trackingInfo.map(item => ({
        carrier: text(item?.carrier), trackingNumber: text(item?.trackingNumber), url: trackingLinks([item?.url])[0] ?? null,
      })) } : {}),
    })) : null,
  };

  const missing = ['id', 'financialStatus', 'fulfillmentStatus', 'updatedAt', 'shipments'].filter(field => details[field] === null);
  if (cancelled === null) missing.push('cancellation.cancelled');
  if (cancelled && !cancelledAt) missing.push('cancellation.cancelledAt');
  if (cancelled && !details.cancellation.reason) missing.push('cancellation.reason');
  details.shipments?.forEach((shipment, index) => {
    for (const field of ['status', 'carrier', 'trackingNumber', 'trackingLinks']) {
      if (shipment[field] === null || shipment[field].length === 0) missing.push(`shipments[${index}].${field}`);
    }
  });
  return { ...details, missing };
}

function policySentence(value) {
  const sentence = text(value);
  if (!sentence) return null;
  const segments = [...new Intl.Segmenter('en', { granularity: 'sentence' }).segment(sentence)];
  if (segments.length !== 1 || /[\r\n]/.test(sentence)) {
    throw new Error('REFUND_POLICY_NOTE must contain one merchant-approved sentence.');
  }
  return sentence;
}

function refundDraft(order, policy, { greeting, closing }) {
  const name = order.orderName;
  const payment = order.financialStatus?.toLowerCase();
  let state = 'needs_review';
  let message = `Thank you for reaching out about order ${name}. We’ll review your refund request and follow up once we’ve confirmed the details.`;
  if (payment === 'paid') {
    message = `Our records show that payment was received for order ${name}. We’ll review your refund request and follow up once we’ve confirmed the details.`;
  } else if (payment === 'partially_refunded') {
    state = 'partially_refunded';
    message = `Our records show that a partial refund was recorded for order ${name}. Please let us know if you’d like us to review the remaining items or charges.`;
  } else if (['refunded', 'fully_refunded'].includes(payment)) {
    state = 'fully_refunded';
    message = `Our records show that order ${name} was fully refunded. Please let us know if you need help checking the refund.`;
  }
  return { orderName: name, state, editable: true, text: [greeting, message, policy, closing].filter(Boolean).join('\n\n') };
}

function snapshotKey(source) {
  return JSON.stringify([source.mode, source.storeKey]);
}

function sameSource(left, right) {
  return left?.mode === right.mode && left.storeKey === right.storeKey && left.timezone === right.timezone &&
    left.shopDomain === right.shopDomain && left.orderHistory?.readAllOrders === right.orderHistory?.readAllOrders;
}

function shopifyFailure(error, details) {
  return new OperationsError(502, error.code, error.message, { ...error.details, ...details });
}

const monthReference = /\b(?:this month|last month|\d{4}-\d{2})\b/gi;
const orderReference = /(?<![\w#])#[A-Za-z0-9][A-Za-z0-9._/-]*|(?<=\border\s)(?=[A-Za-z0-9._/-]*\d)[A-Za-z0-9][A-Za-z0-9._/-]*|(?<![\w#/-])\d{4,}(?![\w/-])/gi;
const writeCommand = /\b(?:send|resend|email|cancel|void|restock|delete|change|update|edit|modify|execute|submit|approve|reject|fulfill|ship|reopen|close|archive|mark|capture)\s+(?:#[A-Za-z0-9]|\d|(?:the|my|a|an|this|that|it|order|refund|return|draft|reply|message|customer)\b)/i;
const explicitWriteCommand = /(?:^|\b(?:please|(?:can|could|would|will) (?:you|we)|and|then)\s+)(?:send|resend|email|cancel|void|delete|fulfill|ship|reopen|close|archive|capture)\b/i;
const refundCommand = /\b(?:issue|process|perform|initiate|apply)\b[^.!?]{0,40}\b(?:refund|return)s?\b|\brefund\s+(?:me\b|(?:(?:the|this|that|my)\s+)?(?:order\s+)?#?\d)/i;
const createCommand = /\b(?:create|start|open)\s+(?:(?:a|an|the)\s+)?(?:refund|return|order)\b(?!\s+(?:draft|reply|response|message|report|summary)\b)/i;

export function createOperations({ database, source, now = Date.now, refundPolicyNote = '', ai = createAi() }) {
  const policy = policySentence(refundPolicyNote);
  const inFlight = new Map();
  let verifiedContext;
  const timestamp = () => new Date(now()).toISOString();
  const result = (type, context, data, selection) => ({
    type, source: context, timestamp: timestamp(), data,
    ...(selection ? { ai: { ...selection.ai, route: selection.route, style: selection.style } } : {}),
  });

  async function storeContext() {
    try {
      const context = await source.context();
      if (context?.mode !== 'live' || !text(context.storeKey) || !text(context.timezone)) {
        throw new Error('Source identity is missing.');
      }
      new Intl.DateTimeFormat('en', { timeZone: context.timezone });
      verifiedContext = {
        mode: context.mode, storeKey: context.storeKey, shopName: text(context.shopName), timezone: context.timezone,
        ...(context.shopDomain ? { shopDomain: context.shopDomain, accessScopes: context.accessScopes,
          orderHistory: context.orderHistory, scanLimits: context.scanLimits } : {}),
      };
      return verifiedContext;
    } catch (error) {
      if (error instanceof ShopifyError) {
        if (['shopify_scopes_missing', 'shopify_shop_mismatch', 'shopify_scope_changed'].includes(error.code)) verifiedContext = null;
        throw shopifyFailure(error);
      }
      throw new OperationsError(502, 'store_unavailable', 'The store source is unavailable or has no valid timezone.');
    }
  }

  function savedSnapshot(context) {
    const cached = database.getSnapshot(snapshotKey(context));
    return sameSource(cached?.source, context) && cached.months && date(cached.timestamp) ? cached : null;
  }

  function refresh(context, automatic = false) {
    const key = JSON.stringify([context.mode, context.storeKey, context.timezone, context.shopDomain, context.orderHistory?.readAllOrders]);
    if (automatic && !inFlight.has(key)) {
      const cached = savedSnapshot(context);
      const age = now() - Date.parse(cached?.timestamp);
      if (cached?.minuteReturns && age >= 0 && age < returnsMinuteMs) return cached;
    }
    if (!inFlight.has(key)) {
      const operation = Promise.resolve().then(async () => {
        const loaded = await source.snapshot();
        if (!sameSource(loaded, context)) throw new Error('Return snapshot has a different source.');
        const snapshotAt = timestamp();
        const aggregates = aggregateReturns(loaded.returns, context.timezone, snapshotAt);
        const snapshot = { source: context, timestamp: snapshotAt, ...aggregates };
        database.saveSnapshot(snapshotKey(context), snapshot);
        return snapshot;
      }).catch((error) => {
        const details = { priorSnapshotAt: savedSnapshot(context)?.timestamp ?? null };
        if (error instanceof ShopifyError) {
          if (['shopify_scopes_missing', 'shopify_shop_mismatch', 'shopify_scope_changed'].includes(error.code)) verifiedContext = null;
          throw shopifyFailure(error, details);
        }
        throw new OperationsError(502, 'refresh_failed', 'Could not refresh returns. Try again or view the last saved report.', {
          ...details,
        });
      }).finally(() => inFlight.delete(key));
      inFlight.set(key, operation);
    }
    return inFlight.get(key);
  }

  async function report(context, input, selection) {
    const month = resolveReportMonth(input, now(), context.timezone);
    if (!month) throw new OperationsError(400, 'invalid_month', 'Use one month in YYYY-MM format, this month, or last month.');
    const snapshot = savedSnapshot(context) ?? await refresh(context);
    return result('returns', context, filterReturns(snapshot, month, context.timezone), selection);
  }

  async function lookup(context, input, type, { selection, style = 'neutral' } = {}) {
    const name = exactOrderName(input);
    if (!name) throw new OperationsError(400, 'invalid_order', 'Enter one exact order name from Shopify Admin.');
    let match;
    try {
      match = await source.lookup(name);
    } catch (error) {
      if (error instanceof ShopifyError) throw shopifyFailure(error);
      throw new OperationsError(502, 'order_unavailable', 'The order source is unavailable. Try again.');
    }
    if (match?.orderName !== name) throw new OperationsError(404, 'order_not_found', `No order exactly matches ${name}.`);
    const order = orderDetails(match);
    if (type !== 'draft') return result(type, context, order, selection);
    const wording = selection ?? await ai.draft(style);
    return result(type, context, refundDraft(order, policy, wording), wording);
  }

  async function ask(context, input) {
    if (typeof input !== 'string' || !input.trim()) throw new OperationsError(400, 'invalid_question', 'Enter a question.');
    const question = input.trim();
    if ([writeCommand, explicitWriteCommand, refundCommand, createCommand].some(pattern => pattern.test(question))) {
      return result('declined', context, { message: 'I can look up orders, report returns, and prepare editable refund drafts. Staff handle changes and sending separately.' }, rulesSelection('unsupported'));
    }

    const months = [...question.matchAll(monthReference)].map(([match]) => resolveReportMonth(match, now(), context.timezone));
    const orderText = question.replace(monthReference, ' ');
    const names = new Set([...orderText.matchAll(orderReference)].map(([match]) => exactOrderName(match.replace(/\.$/, ''))));
    const draft = /\b(?:draft|write|compose|prepare)\b|\brefund (?:reply|response|message)\b/i.test(question);
    const returns = /\b(?:returns?|returned|skus?|processed units)\b/i.test(question);
    const clarification = (message, selection = rulesSelection('unsupported')) => result('clarification', context, { message }, selection);
    const monthQuery = months.length || (returns && !names.size && !draft);
    const monthPrompt = 'Ask for one returns month using this month, last month, or YYYY-MM.';
    const orderPrompt = 'Ask for one exact order name from Shopify Admin, or one returns month.';
    if (monthQuery) {
      if (months.includes(null) || new Set(months).size !== 1 || names.size || draft) {
        return clarification(monthPrompt);
      }
    } else if (names.size !== 1 || names.has(null) || /\b(?:and|or|versus|vs\.?)\s+(?:#?\d+|another order)\b/i.test(question)) {
      return clarification(orderPrompt);
    }

    const style = /\bfriendly\b/i.test(question) ? 'friendly' : /\bformal\b/i.test(question) ? 'formal' : 'neutral';
    const redacted = question.replace(/\b[\w.+%-]+@[\w.-]+\.[A-Za-z]{2,}\b/g, '[email]')
      .replace(monthReference, '[month]').replace(orderReference, '[order]');
    const selection = await ai.route({
      question: redacted, style,
      choices: monthQuery ? ['returns', 'unsupported'] : ['order', 'draft', 'unsupported'],
      fallbackRoute: monthQuery ? 'returns' : draft ? 'draft' : 'order',
    });
    if (selection.route === 'unsupported') {
      return clarification('I could not match that request. Ask for order details, a refund draft, or a monthly returns report.', selection);
    }
    if (selection.route === 'returns') return report(context, months[0], selection);
    return lookup(context, names.values().next().value, selection.route, { selection });
  }

  return {
    async execute(type, body = {}) {
      const canReadLocal = type === 'returns' && verifiedContext?.shopDomain && savedSnapshot(verifiedContext);
      const context = canReadLocal ? verifiedContext : await storeContext();
      try {
        switch (type) {
          case 'store': {
            const snapshot = savedSnapshot(context);
            return result(type, context, {
              ...context,
              historyMonths: snapshot ? Object.keys(snapshot.months).sort() : [],
              lastSuccessfulRefresh: snapshot?.timestamp ?? null,
              dailyReturns: snapshot?.dailyReturns ?? null,
              minuteReturns: snapshot?.minuteReturns ?? null,
            });
          }
          case 'order': return await lookup(context, body.order, type);
          case 'draft': {
            const style = body.style === undefined ? 'neutral' : body.style;
            if (!isDraftStyle(style)) throw new OperationsError(400, 'invalid_style', 'Choose neutral, friendly, or formal.');
            return await lookup(context, body.order, type, { style });
          }
          case 'returns': return await report(context, body.month);
          case 'refresh': {
            const snapshot = await refresh(context, body.automatic === true);
            return {
              type,
              source: snapshot.source,
              timestamp: snapshot.timestamp,
              data: { snapshotAt: snapshot.timestamp, months: Object.keys(snapshot.months).sort(),
                dailyReturns: snapshot.dailyReturns, minuteReturns: snapshot.minuteReturns },
            };
          }
          case 'ask': return await ask(context, body.question);
          default: throw new Error('Unknown operations request.');
        }
      } catch (error) {
        if (error instanceof OperationsError) error.source = context;
        throw error;
      }
    },
  };
}
