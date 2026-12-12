# Flowxy

Flowxy is a self-hosted Shopify operations desk for order lookups, editable refund replies, and processed returns reports. It uses your own Shopify store and stores staff accounts and returns snapshots in a local SQLite database.

Download or clone this repository and follow the [complete integration and usage guide](docs/INTEGRATION.md). Use Node.js 24.12.0 or newer in the 24.x series. Flowxy needs no runtime npm packages or build step.

- [Configuration reference](docs/configuration.md) for Shopify, staff access, AI providers, and workflow credentials
- [24/7 hosting and n8n Cloud](docs/HOSTING.md) for deploying Flowxy behind HTTPS and connecting remote workflows
- [Operations API](docs/operations.md) for the dashboard and n8n API contracts
- [Store acceptance checklist](docs/ACCEPTANCE.md) for checking your connection against Shopify Admin

Run `npm test` for the project checks. On Windows with Edge or Chrome installed, run `npm run test:browser` for the interface checks. Both suites use isolated test fixtures and make no live Shopify calls.
