# Configuration

`npm.cmd start` reads `.env` from the project root when the file exists. Environment variables already set in PowerShell take precedence. Flowxy binds to `127.0.0.1`.

| Variable | Default | Purpose |
| --- | --- | --- |
| `DATA_MODE` | `setup` | The connection command switches to `live` after saving the initial snapshot. |
| `PORT` | `4173` | Local HTTP port. |
| `PUBLIC_ORIGIN` | empty | HTTPS address for a hosted install, such as `https://flowxy.example.com`. Flowxy validates the incoming host and browser origin against it and uses Secure cookies. Set up a reverse proxy on the same host. |
| `AI_PROVIDER` | `rules` | `rules`, `ollama`, or explicitly enabled `hosted`. |
| `AI_MODEL` | `qwen2.5:1.5b` | Installed Ollama model name or the hosted provider's model ID. |
| `AI_CHAT_URL` | empty | Hosted-only full HTTPS chat completions endpoint, such as `https://api.example.com/v1/chat/completions`. |
| `AI_API_KEY` | empty | Hosted-only server bearer key. Keep it in `.env` or a server environment variable. |
| `SYNC_TOKEN` | empty | Enables the returns machine route with a single bearer token of at least 32 printable ASCII characters, without spaces. |
| `ASSISTANT_TOKEN` | empty | Enables the assistant machine route. Use a separate token with the same length and character requirements. |
| `REFUND_POLICY_NOTE` | empty | Optional merchant-approved policy sentence appended to refund drafts. |

The following settings are required to connect a Shopify store.

| Variable | Purpose |
| --- | --- |
| `SHOPIFY_SHOP` | Canonical `myshopify.com` hostname or its shop handle. |
| `SHOPIFY_CLIENT_ID` | Client ID of the merchant-owned Dev Dashboard app. |
| `SHOPIFY_CLIENT_SECRET` | Client secret of the same installed app. |

## Read-only Shopify connection

Use a Dev Dashboard app owned by the merchant and installed on a store in the same Shopify organization. Grant `read_orders` and `read_returns`. Add `read_all_orders` when Shopify has approved older-order access. Without that additional scope, Shopify limits access to orders created within the preceding 60 days, including the parent orders available for returns reporting. [Shopify client credentials grant](https://shopify.dev/docs/apps/build/authentication-authorization/client-credentials-grant) · [Shopify order scopes](https://shopify.dev/docs/api/usage/access-scopes#orders-permissions)

Follow the [integration guide](INTEGRATION.md#2-connect-shopify) to connect your store. The optional exact order check validates an order in the accessible history. A successful connection saves a snapshot before marking the installation live. To reconnect the same store, rerun `npm run connect:shop`.

Flowxy requests the fields needed for shop context, order lookups, and returns reports. Access tokens stay in process memory and renew before expiration.

### Verify a separate development store

Set the three Shopify credentials in private `.env` for the development installation. Create `data/shopify-verification.json` with the Shopify Admin comparison values. Set `shop` to the development store's canonical hostname as shown in Shopify Admin. The verifier checks that it matches `SHOPIFY_SHOP` before contacting Shopify. Both paths are Git-ignored.

```json
{
  "shop": "replace-with-dev-store.myshopify.com",
  "timezone": "Asia/Tokyo",
  "readAllOrders": false,
  "order": {
    "name": "#1042",
    "financialStatus": "paid",
    "fulfillmentStatus": "fulfilled",
    "cancelled": false,
    "shipmentCount": 1
  },
  "returns": [
    { "month": "2026-11", "totalUnits": 8, "blankSkuUnits": 0 }
  ]
}
```

Replace every example with the development-store values. Use lowercase statuses with underscores, such as `partially_refunded`, and use `null` for a missing status. The shipment count is optional. Use one entry per report month. For the returns comparison, count processed units by return creation month in the store timezone and align the parent-order coverage with the installation's actual grants. Follow the [Shopify comparison procedure](ACCEPTANCE.md).

Run `npm.cmd run verify:shop`. It reads Shopify using the real connector and builds the returns snapshot in memory. It prints the timezone, order-access coverage, pass or fail comparisons, and limited operation diagnostics. Credentials and order values stay private. To activate a merchant store, follow the separate connection procedure after approval.

## Staff access

Usernames are case-insensitive and can contain 1 to 64 ASCII letters, digits, dots, underscores, or hyphens. Start with a letter or digit. Use the hidden prompts to choose a password with `--password` or `--reset-password`. The generated password commands display the password once in the private terminal. SQLite stores the per-account salt and scrypt digest.

The desk uses an eight-hour HttpOnly, SameSite=Strict session cookie. Hosted installations use a Secure `__Host-` cookie scoped to the Flowxy hostname. Failed sign-ins are limited to five per account within five minutes. Unknown usernames share their own limit. The server runs up to five password checks at once. Browser POSTs require the exact desk origin, and signing out revokes the session. [OWASP login throttling](https://cheatsheetseries.owasp.org/cheatsheets/Authentication_Cheat_Sheet.html#login-throttling) · [Cookie prefixes](https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Headers/Set-Cookie#cookie_prefixes)

## AI providers

Keep `AI_PROVIDER=rules` for deterministic routing and neutral drafts. To try the local model, confirm `AI_MODEL` is installed in Ollama, change `AI_PROVIDER` to `ollama`, and restart Flowxy. In **Refunds & replies**, select **Friendly** and generate a draft for an accessible order from your store. Ollama receives non-streaming, schema-constrained JSON requests at `http://127.0.0.1:11434/api/chat`. [Ollama structured outputs](https://docs.ollama.com/capabilities/structured-outputs)

Hosted mode requires explicitly setting `AI_PROVIDER=hosted` and supplying `AI_CHAT_URL`, `AI_MODEL`, and `AI_API_KEY` on the server. Use a Chat Completions endpoint that supports JSON mode and `max_completion_tokens`. The key is sent in the HTTPS Authorization header to the configured endpoint. [OpenAI Chat Completions reference](https://developers.openai.com/api/reference/resources/chat)

The chat request carries the model ID, instructions, allowed choices, and the requested style. Copilot also sends up to 600 characters of the staff question with matched order and month references and recognizable email addresses replaced by placeholders. Other words in the question can still reach the selected provider, so leave customer details and secrets out of free-form questions. The draft form sends only the style to the model. The application composes payment facts, order identifiers, and merchant policy locally after validation. Direct order and returns endpoints run locally without inference.

The API and interface label accepted selections **Ollama assisted** or **Hosted AI assisted**. **Rules** marks deterministic processing. **Neutral fallback** means a model attempt failed, timed out after 20 seconds, or returned an invalid selection. To roll back, set `AI_PROVIDER=rules` in `.env`, clear any PowerShell override for `AI_PROVIDER`, and restart Flowxy. Staff accounts and saved reports remain available after the restart. Staff sign in again to renew their sessions.
