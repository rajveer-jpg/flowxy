import { storeMonths } from '../../src/returns.js';

const store = {
  storeKey: 'fixture-shop',
  shopName: 'Fixture shop',
  timezone: 'Asia/Tokyo',
  mode: 'live',
};

function shipment(status, trackingNumber) {
  return {
    status,
    carrier: 'Demo Parcel',
    trackingNumber,
    trackingLinks: trackingNumber ? [`https://tracking.example.invalid/${trackingNumber}`] : [],
  };
}

const orders = new Map([
  ['#1042', {
    id: 'demo-order-1042',
    orderName: '#1042',
    financialStatus: 'paid',
    fulfillmentStatus: 'fulfilled',
    updatedAt: '2026-01-10T01:00:00Z',
    cancellation: { cancelled: false },
    shipments: [shipment('in_transit', 'DEMO1042-1')],
  }],
  ['#1043', {
    id: 'demo-order-1043',
    orderName: '#1043',
    financialStatus: 'partially_refunded',
    fulfillmentStatus: 'fulfilled',
    updatedAt: '2026-01-10T02:00:00Z',
    cancellation: { cancelled: false },
    shipments: [shipment('delivered', 'DEMO1043-1'), shipment('shipped', null)],
  }],
  ['#1044', {
    id: 'demo-order-1044',
    orderName: '#1044',
    financialStatus: 'refunded',
    fulfillmentStatus: 'fulfilled',
    updatedAt: '2026-01-10T03:00:00Z',
    cancellation: { cancelled: false },
    shipments: [shipment('delivered', 'DEMO1044-1')],
  }],
  ['#1045', {
    id: 'demo-order-1045',
    orderName: '#1045',
    financialStatus: 'paid',
    fulfillmentStatus: 'unfulfilled',
    updatedAt: '2026-01-10T04:00:00Z',
    cancellation: { cancelled: false },
    shipments: [],
  }],
]);

function demoReturn(month, status, items) {
  return {
    status,
    createdAt: `${month}-01T00:00:00+09:00`,
    lines: items.map(([sku, processedQuantity], index) => ({ id: `${month}-${index}`, sku, processedQuantity })),
  };
}

export function createFixtureSource(now = Date.now) {
  return {
    context() {
      return { ...store };
    },
    lookup(orderName) {
      const name = String(orderName).trim();
      const key = name.startsWith('#') ? name : `#${name}`;
      const order = orders.get(key);
      return order ? structuredClone(order) : null;
    },
    snapshot() {
      const { current, prior } = storeMonths(now(), store.timezone);
      return {
        ...store,
        returns: [
          demoReturn(current, 'OPEN', [['LINEN-INDIGO-M', 7], ['CUP-ASH', 3], ['TRAY-OAK', 2], ['', 1]]),
          demoReturn(prior, 'CLOSED', [['CUP-ASH', 5], ['TRAY-OAK', 3]]),
        ],
      };
    },
  };
}
