# Install and use Flowxy

Flowxy is an internal, read-only desk for one Shopify store per installation. Each merchant installs an app in its own Shopify organization, runs its own Flowxy instance, and creates its own staff accounts. Keep separate folders and databases for separate shops.

For a 24/7 installation on a server or a connection to n8n Cloud, start with the [hosting guide](HOSTING.md). The sections below cover local setup and staff usage.

## 1. Download

1. On GitHub use **Code → Download ZIP** or clone the repository and open that folder in a terminal. When downloading a release ZIP, extract it first.
2. Install Node.js 24.12.0 or a newer 24.x version. Verify with `node --version`.
3. From the project folder, create a private configuration file. On Windows use `Copy-Item .env.example .env`. On macOS and Linux use `cp .env.example .env`. Keep `.env`, `data/`, and backups off GitHub.

The commands below use `npm`. In Windows PowerShell, use `npm.cmd` if the shell blocks `npm.ps1`.

## 2. Connect Shopify

1. In your Shopify Dev Dashboard, create an app in the same organization as the target store. Configure the required app URLs in the Dev Dashboard. Flowxy connects server to server, so it does not need a public callback or embedded Shopify Admin page. Release the app version with `read_orders` and `read_returns`, then install it on the target store. If Shopify approves `read_all_orders`, add that scope to the app version and ensure the installation grants it. Otherwise Shopify limits parent order coverage to orders created within the last 60 days. [Create and install a Dev Dashboard app](https://shopify.dev/docs/apps/build/dev-dashboard/create-apps-using-dev-dashboard) · [Shopify order scopes](https://shopify.dev/docs/api/usage/access-scopes#orders-permissions)
2. Copy the app’s **Client ID** and **Client secret** from its Dev Dashboard settings. Set the following in your private `.env` using the store’s canonical Shopify hostname from Shopify Admin.

   ```dotenv
   DATA_MODE=setup
   SHOPIFY_SHOP=your-store.myshopify.com
   SHOPIFY_CLIENT_ID=
   SHOPIFY_CLIENT_SECRET=
   ```

3. Verify the installation and build the initial returns snapshot.

   ```sh
   npm run check:shop
   npm run connect:shop
   ```

   If you have an accessible order, add an exact order check with `npm run connect:shop -- "#YOUR-ORDER-NUMBER"`. Use the exact name as shown in Shopify Admin. A shop with no orders can connect without this optional check.

The connection command verifies shop access, scans the available returns, and sets `DATA_MODE=live` only after a complete snapshot is saved. If a check fails, correct the credentials or grants and rerun it. The installer uses the Shopify client credentials grant, which requires the app and store to be in the same organization. [Shopify client credentials grant](https://shopify.dev/docs/apps/build/authentication-authorization/client-credentials-grant)

## 3. Create staff sign-in and start

In a private, interactive terminal run the following, replacing `your-username` with the staff username you want.

```sh
npm run staff -- --password your-username
npm start
```

Enter and confirm your password at the hidden prompts. Use 12 to 256 characters. A username is case-insensitive and can contain letters, digits, dots, underscores, and hyphens. Open [Flowxy](http://127.0.0.1:4173/) and sign in with the credentials you created.

Create a separate account for each staff member. To change a password use `npm run staff -- --reset-password your-username`. To remove an account use `npm run staff -- --remove your-username`. You can also generate a password with `npm run staff -- your-username`. The generator displays the password once in the private terminal. Resetting or removing an account revokes its sessions.

## 4. Use the dashboard

| Area | Use |
| --- | --- |
| Overview | Review monthly totals, top returned SKUs, seven daily bars, and priority queries for the connected store. |
| Orders | Enter one exact order name. Open its details to see payment, fulfillment, cancellation, and each shipment’s available tracking. |
| Refunds & replies | Enter an exact order name and select a tone. Review, edit, and copy the generated draft. Staff handle any sending or refund separately. |
| Returns analytics | Choose a month to view the SKU ranking, prior-month comparison when available, and CSV export. Missing SKU units have their own count. |
| Settings | Check the connected store name, timezone, grants, and last successful returns refresh. Use **Refresh returns** to request a new scan. |

Returns are counted by return creation month in the shop timezone. The desk sums processed units on open or closed returns. A zero total can reflect zero results within the available order coverage. Compare the first run against [your Shopify Admin](ACCEPTANCE.md).

## 5. Configure Ask assistant

The dashboard assistant works immediately with the built-in rules. Ask for one exact order or one report month, for example “Which SKUs had the most processed returns this month?” For a refund reply, name one order from your store. The answer contains the store source and fetch time. The assistant prepares replies and looks up data. Staff review any reply before using it.

For optional local model assistance, run Ollama on the Flowxy host, install your chosen model, set `AI_PROVIDER=ollama` and `AI_MODEL` in `.env`, and restart. For a hosted model, data handling and required settings are in the [AI configuration](configuration.md#ai-providers).

## 6. Connect n8n workflows

The templates use a placeholder HTTPS hostname. For n8n Cloud or a separate server, replace it with the public Flowxy hostname from the [hosting guide](HOSTING.md#4-connect-n8n-cloud-or-a-separate-n8n-server). If both apps are local and share a network namespace, use `http://127.0.0.1:4173` in the HTTP Request URLs with `PUBLIC_ORIGIN` left blank.

1. Run the command below once per workflow you want to enable. Set the first token as `SYNC_TOKEN` for nightly returns and a different token as `ASSISTANT_TOKEN` for the assistant. Keep unused settings empty, then restart Flowxy.

   ```sh
   node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"
   ```

2. In n8n create a **Header Auth** credential per token. Set the header name to `Authorization` and the value to `Bearer YOUR_TOKEN`, with a space after `Bearer`. Select the matching credential on each imported HTTP Request node. Keep tokens out of workflow JSON and execution data. [n8n import guide](https://docs.n8n.io/workflows/export-import/) · [HTTP Request credentials](https://docs.n8n.io/integrations/builtin/credentials/httprequest/)
3. For nightly refresh, import [nightly-returns.json](../workflows/nightly-returns.json). Set a workflow timezone and desired local start time. The template uses 02:00 UTC. Run **Manual Trigger**, confirm a successful response and a fresh timestamp in Flowxy Settings, then publish the workflow.
4. For automated questions, import [assistant.json](../workflows/assistant.json). Set the credential on **Ask Flowxy**. In your calling workflow add **Execute Sub-workflow**, select **Flowxy assistant**, and map the string field `question`. For the first run send “Which SKUs had the most processed returns this month?” and expect a `returns` response. The HTTP node returns the same structured answer as the dashboard. Treat the results as staff-only and keep caller workflows restricted. [Execute Sub-workflow Trigger](https://docs.n8n.io/integrations/builtin/core-nodes/n8n-nodes-base.executeworkflowtrigger)

The templates use separate credentials for refreshing snapshots and asking questions. You can add internal reporting or review steps in n8n after checking the response `type`. Keep n8n’s saved execution data settings aligned with who should be able to see operational data.

## 7. Keep it running

- For scheduled jobs and HTTPS access from other hosts, use the [systemd and Caddy setup](HOSTING.md). A local-only install can use an SSH tunnel that forwards local port 4173 to the server’s loopback port.
- Restart Flowxy after changing `.env`. Staff sign in again after each restart. To switch a previously configured installation to a different store, use a separate install directory so staff accounts and store data are separate.
- Back up the private `.env`, the complete `data/` directory, and n8n’s database and credential encryption key. Pause refreshes and stop Flowxy and staff-management commands before copying SQLite. Restore and check sign-in, shop identity, and one manual refresh before re-enabling scheduling.
- For an older Flowxy installation, keep the existing database for your staff accounts. Set `DATA_MODE=setup` in your private `.env`, fill in your Shopify app credentials, and run the connection procedure above. Stop older preview processes before starting the new release.

### Troubleshooting

- **App or shop rejected**. Verify the canonical hostname, the client ID and secret, app installation, and that the app and store are in the same organization.
- **Missing older orders**. Check the scope coverage in Settings. A returns report can omit a recent return if the parent order is outside the accessible order window.
- **Refresh stops at a scan limit**. This version is sized for smaller stores. Flowxy preserves the previous complete report and displays the scan error. See the [scan limits](operations.md#source-contract).
- **n8n returns 401 or 404**. Confirm you restarted Flowxy after setting the appropriate token, that the node uses its matching credential, and that its URL matches the current Flowxy host port. A disabled job route returns 404.
- **Dashboard still appears unconfigured**. Check that you started from the project root and that no shell environment variable overrides `DATA_MODE` or the Shopify credentials in `.env`.
