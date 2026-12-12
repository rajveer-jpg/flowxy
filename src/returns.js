const countedStatuses = ['OPEN', 'CLOSED'];
const monthPattern = /^(?!0000)\d{4}-(?:0[1-9]|1[0-2])$/;
export const returnsMinuteMs = 60_000;

function dateFormatter(timezone) {
  return new Intl.DateTimeFormat('en', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit' });
}

function formatStoreDate(formatter, timestamp) {
  const parts = formatter.formatToParts(timestamp);
  const year = parts.find(({ type }) => type === 'year').value.padStart(4, '0');
  const month = parts.find(({ type }) => type === 'month').value;
  const day = parts.find(({ type }) => type === 'day').value;
  return `${year}-${month}-${day}`;
}

export function storeMonths(timestamp, timezone) {
  const current = formatStoreDate(dateFormatter(timezone), timestamp).slice(0, 7);
  const [year, month] = current.split('-').map(Number);
  const prior = month === 1 ? `${String(year - 1).padStart(4, '0')}-12` :
    `${String(year).padStart(4, '0')}-${String(month - 1).padStart(2, '0')}`;
  return { current, prior };
}

export function resolveReportMonth(input, timestamp, timezone) {
  if (typeof input !== 'string') return null;
  const month = input.trim().toLowerCase();
  if (monthPattern.test(month)) return month;
  if (month !== 'this month' && month !== 'last month') return null;
  const months = storeMonths(timestamp, timezone);
  return month === 'this month' ? months.current : months.prior;
}

function emptyTotals() {
  return { items: [], blankSkuUnits: 0, totalUnits: 0 };
}

function dailyWindow(lastDay) {
  const end = new Date(`${lastDay}T00:00:00Z`);
  const first = new Date(end);
  first.setUTCDate(first.getUTCDate() - 6);
  return new Map(Array.from({ length: 7 }, (_, index) => {
    const date = new Date(first);
    date.setUTCDate(date.getUTCDate() + index);
    return [date.toISOString().slice(0, 10), 0];
  }));
}

export function aggregateReturns(returns, timezone, snapshotAt) {
  if (!Array.isArray(returns)) throw new Error('A complete return list is required.');
  const formatter = dateFormatter(timezone);
  const snapshotTime = Date.parse(snapshotAt);
  const dailyUnits = dailyWindow(formatStoreDate(formatter, snapshotTime));
  const lastMinute = Math.floor(snapshotTime / returnsMinuteMs);
  const minuteUnits = new Map(Array.from({ length: 7 }, (_, index) => [lastMinute - 6 + index, 0]));
  const months = new Map();
  const seen = new Map();

  for (const record of returns) {
    if (typeof record?.status !== 'string') throw new Error('Return status is missing.');
    if (!countedStatuses.includes(record.status)) continue;
    const created = Date.parse(record.createdAt);
    if (!Number.isFinite(created) || !/(?:Z|[+-]\d{2}:\d{2})$/i.test(record.createdAt) || !Array.isArray(record.lines)) {
      throw new Error('Return creation time or lines are missing.');
    }
    const day = formatStoreDate(formatter, created);
    const minute = Math.floor(created / returnsMinuteMs);
    const month = day.slice(0, 7);
    if (!months.has(month)) months.set(month, { skus: new Map(), blankSkuUnits: 0, totalUnits: 0 });
    const totals = months.get(month);

    for (const line of record.lines) {
      const { id, sku, processedQuantity: units } = line;
      if (typeof id !== 'string' || !id || (sku != null && typeof sku !== 'string') ||
          !Number.isSafeInteger(units) || units < 0) {
        throw new Error('Return line identifier, SKU, or processed quantity is invalid.');
      }
      const key = sku?.trim() ? sku : '';
      const prior = seen.get(id);
      if (prior) {
        if (prior.minute !== minute || prior.key !== key || prior.units !== units) {
          throw new Error('Duplicate return line has conflicting data.');
        }
        continue;
      }
      seen.set(id, { minute, key, units });
      if (!units) continue;
      totals.totalUnits += units;
      if (!Number.isSafeInteger(totals.totalUnits)) throw new Error('Return quantity exceeds the safe integer range.');
      if (dailyUnits.has(day)) dailyUnits.set(day, dailyUnits.get(day) + units);
      if (minuteUnits.has(minute)) minuteUnits.set(minute, minuteUnits.get(minute) + units);
      if (key) totals.skus.set(key, (totals.skus.get(key) ?? 0) + units);
      else totals.blankSkuUnits += units;
    }
  }

  const monthlyReturns = Object.fromEntries([...months].map(([month, { skus, blankSkuUnits, totalUnits }]) => {
    const items = [...skus].map(([sku, units]) => ({ sku, units }));
    items.sort((a, b) => b.units - a.units || (a.sku < b.sku ? -1 : Number(a.sku > b.sku)));
    return [month, { items, blankSkuUnits, totalUnits }];
  }));
  const minuteReturns = [...minuteUnits].map(([minute, totalUnits]) => ({
    timestamp: new Date(minute * returnsMinuteMs).toISOString(), totalUnits,
  }));
  return { months: monthlyReturns, dailyReturns: [...dailyUnits].map(([date, totalUnits]) => ({ date, totalUnits })), minuteReturns };
}

export function filterReturns(snapshot, month, timezone) {
  return {
    filters: { month, timezone, returnStatuses: [...countedStatuses], dateField: 'return.createdAt' },
    snapshotAt: snapshot.timestamp,
    ...(snapshot.months[month] ?? emptyTotals()),
  };
}
