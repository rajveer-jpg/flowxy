# Operations API

Staff routes require a signed-in session. Browser POSTs require the desk origin and an `application/json` body. Machine routes accept a bearer token and can be called without a browser origin. The returns job uses `SYNC_TOKEN` and the assistant job uses `ASSISTANT_TOKEN`. Leaving a token empty disables its endpoint.

Hosted installs use the HTTPS `PUBLIC_ORIGIN` to validate the request host and browser origin. Machine callers can use that same origin from another host. See the [hosting guide](HOSTING.md).

| Method and path | Body | Result |
| --- | --- | --- |
| `GET /api/store` | | Store name, key, data mode, timezone, saved returns months, and last successful refresh. Live results also show installed scopes, older-order access, and scan limits. |
| `POST /api/order` | `{"order":"#1042"}` | Exact order, payment and fulfillment status, cancellation, shipments, carrier, tracking links, and update time. |
| `POST /api/draft` | `{"order":"#1043","style":"friendly"}` | Editable draft text and a `partially_refunded`, `fully_refunded`, or `needs_review` state. Style is optional and accepts `neutral`, `friendly`, or `formal`. |
| `POST /api/returns` | `{"month":"this month"}` | Processed units by SKU, blank-SKU units, total units, applied filters, and snapshot time. |
| `POST /api/refresh` | `{}` | Refresh the returns snapshot and report its timestamp and available months. |
| `POST /api/ask` | `{"question":"Where is order #1042?"}` | The matching read result, an input clarification, or a declined write request. |
| `POST /api/jobs/returns` | Optional `{}` | The same returns refresh available to the machine bearer token. |
| `POST /api/jobs/ask` | `{"question":"Which SKUs had the most processed returns this month?"}` | Same read-only answer contract as the staff assistant. |

Success responses contain `type`, `source`, `timestamp`, and `data`. Order results use `null` for unknown fields and list unavailable fields in `missing`. An empty shipment array means there are no shipments. Numeric shorthand such as `1042` resolves to `#1042` and is checked against the exact result name.

Draft and Copilot responses also include `ai` with the selected route, effective style, provider, status, and display label. Accepted model responses include the model ID. Fallback responses include a machine-readable reason. See [AI provider configuration](configuration.md#ai-providers) for data handling and rollback.

Error responses contain `type: "error"`, `code`, `error`, `timestamp`, and `source` when known. Invalid inputs receive HTTP 400, signed-out requests 401, disallowed browser origins 403, unknown orders 404, and upstream failures 502. A refresh failure includes `details.priorSnapshotAt` when a saved report is available.

The report groups `OPEN` and `CLOSED` returns by their creation month in the store timezone and sums processed quantities. It deduplicates return line IDs, preserves SKU case, and lists missing or whitespace-only SKUs as `blankSkuUnits`. SKU rows sort by descending units and then by SKU. Zero-result months return empty rows and zero totals. Reports filter the saved snapshot locally. The connection command saves the first live snapshot. A refresh replaces it only after the complete result passes validation.

`GET /api/store` and returns refresh responses supply `dailyReturns`, seven `{date, totalUnits}` entries ending on the store-local snapshot date. These totals use the same processed quantities grouped by return creation day. An older snapshot has `dailyReturns: null` until a successful refresh.

These responses also supply `minuteReturns`, seven `{timestamp, totalUnits}` entries ending in the snapshot minute. The Overview chart uses `dailyReturns`. It leaves days with zero processed units blank and requests a refresh every minute while visible. Automatic requests reuse a recent compatible snapshot when available, and concurrent scans share the existing refresh operation.

Overview shows up to two priority queries from connection and refresh status and the selected returns report. Failed operations appear before missing SKUs or an increase against a saved prior month. **Review manually** opens Settings or the relevant report. **Ask assistant** submits a question for the relevant returns month through the existing read-only assistant.

## Example questions

- Where is order #1042?
- What are the tracking details for order #1043?
- Has order #1044 been fully refunded?
- Draft a refund reply for order #1043.
- Draft a friendly refund reply for order #1043.
- Which SKUs had the most processed returns this month?
- How many units were returned last month?
- Show me returns for 2026-12.

Use one order or one month per question. Refund drafts are editable text for staff to review. Write requests such as sending a reply or issuing a refund receive a `declined` result.

## Source contract

A source supplies `context()`, `lookup(orderName)`, and `snapshot()`. The snapshot supplies `mode`, `storeKey`, `timezone`, and `returns`. Each counted return supplies `status`, `createdAt` with an offset, and `lines` containing globally unique `id` values, `sku`, and nonnegative `processedQuantity`. Repeated line IDs must agree on the creation minute, SKU, and quantity. Live snapshots are scoped to the Shopify store and its older-order access. See [Shopify cutover and rollback](configuration.md#read-only-shopify-connection).

The read-only adapter uses Admin GraphQL `2026-10` and checks Shopify’s served API-version header. It pages `orders` using the return-status filter without an order-creation month constraint. It then pages `Order.returns` and `Return.returnLineItems` for the included return statuses. Quantities come from `ReturnLineItemType.processedQuantity`. Verified SKUs come from `ReturnLineItem.fulfillmentLineItem.lineItem.sku`. [Shopify orders](https://shopify.dev/docs/api/admin-graphql/2026-10/queries/orders) · [Shopify ReturnLineItemType](https://shopify.dev/docs/api/admin-graphql/2026-10/interfaces/ReturnLineItemType) · [Shopify API versioning](https://shopify.dev/docs/api/usage/versioning)

Each scan has limits of 500 parent orders, 1,000 returns, 10,000 line records, 1,600 connection pages, and two minutes. Each network request has a 10-second timeout, and throttling gets at most two retries. Hitting a limit returns `shopify_scan_limit` with the dimension and limit. A failed scan leaves the previous snapshot available. When the Shopify grant covers only recent orders, the report displays that coverage separately from the saved returns months.
