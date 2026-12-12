# Host Flowxy and connect n8n Cloud

Run Flowxy on a Linux server with a public HTTPS address. Staff open that address to sign in. n8n Cloud or n8n on another server calls the same address with a separate token for each job. The Flowxy process listens on loopback behind Caddy.

Each Shopify merchant can install a copy using its own Shopify app, private configuration, database, and staff accounts. For multiple merchants on one server, use a separate installation directory, Linux user, systemd service, loopback port, and HTTPS hostname per merchant. Each app and store must belong to the same Shopify organization for the client credentials grant. [Shopify client credentials grant](https://shopify.dev/docs/apps/build/authentication-authorization/client-credentials-grant)

## 1. Prepare the server

1. Choose a Linux host with systemd, install Node.js 24.12.0 or newer in the 24.x series, and install Caddy. Confirm `node --version` and `command -v node`. [Node.js downloads](https://nodejs.org/en/download) · [Install Caddy](https://caddyserver.com/docs/install)
2. Point a DNS record, such as `flowxy.your-domain.com`, to the host and allow inbound ports 80 and 443 for Caddy. Keep port 4173 on loopback. Caddy issues and renews the HTTPS certificate once the hostname resolves and validation requests can reach the host. [Caddy automatic HTTPS](https://caddyserver.com/docs/automatic-https)
3. Extract a fresh copy of the Flowxy source ZIP. From the directory that contains the extracted `flowxy` folder, run the following once.

   ```sh
   sudo useradd --system --user-group --home-dir /srv/flowxy --shell /usr/sbin/nologin flowxy
   sudo install -d -o flowxy -g flowxy -m 0750 /srv/flowxy
   sudo cp -a flowxy/. /srv/flowxy/
   sudo chown -R flowxy:flowxy /srv/flowxy
   cd /srv/flowxy
   sudo -u flowxy install -m 0600 .env.example .env
   ```

## 2. Connect Shopify and create the staff account

Use the app credentials and read scopes from the [Shopify setup instructions](INTEGRATION.md#2-connect-shopify). Edit `/srv/flowxy/.env` with `sudo -u flowxy nano .env`. For a new installation set these values using your own hostname and credentials.

```dotenv
DATA_MODE=setup
PORT=4173
PUBLIC_ORIGIN=https://flowxy.your-domain.com
SHOPIFY_SHOP=your-store.myshopify.com
SHOPIFY_CLIENT_ID=
SHOPIFY_CLIENT_SECRET=
```

The origin must be HTTPS and match the hostname in Caddy. Flowxy uses it to verify browser requests and mark staff cookies as `Secure`. Leave `PUBLIC_ORIGIN` empty for the separate local HTTP setup.

Generate two independent tokens if you plan to use both workflows. Run `node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"` once per token in a private terminal. Put the returns token in `SYNC_TOKEN` and the assistant token in `ASSISTANT_TOKEN`. Leave unused token fields blank.

From `/srv/flowxy`, connect the store and create an account as the service user so both use the same SQLite database.

```sh
sudo -u flowxy npm run check:shop
sudo -u flowxy npm run connect:shop
sudo -u flowxy npm run staff -- --password your-username
```

## 3. Start Flowxy and Caddy

1. The [service file](../deploy/flowxy.service) expects Node at `/usr/bin/node`. If `command -v node` reported another system-wide path, update `ExecStart` before copying the unit. Use a Node installation accessible to the `flowxy` service account.
2. Install and start the service. `enable` starts it at boot, and the unit restarts Flowxy after a failure.

   ```sh
   sudo install -m 0644 deploy/flowxy.service /etc/systemd/system/flowxy.service
   sudo systemctl daemon-reload
   sudo systemctl enable --now flowxy
   sudo systemctl status flowxy --no-pager
   ```

3. Set the hostname in [deploy/Caddyfile](../deploy/Caddyfile) to match `PUBLIC_ORIGIN`. Keep the reverse proxy upstream at `127.0.0.1:4173` unless you changed `PORT`. Copy the site block into `/etc/caddy/Caddyfile`, preserving any other hosted sites. If staff connect from a fixed IP or VPN exit, you can add this block inside the site. Replace the example network with your staff network and keep the two token-protected job paths reachable from n8n.

   ```caddy
   @outsideStaff {
       not path /api/jobs/returns /api/jobs/ask
       not remote_ip 203.0.113.10/32
   }
   respond @outsideStaff 403
   ```

   ```sh
   sudo caddy validate --config /etc/caddy/Caddyfile
   sudo systemctl enable --now caddy
   sudo systemctl reload caddy
   ```

4. Open your HTTPS hostname, sign in, then confirm the store name and returns snapshot in **Settings**. Check `sudo journalctl -u flowxy -n 50 --no-pager` and `sudo journalctl -u caddy -n 50 --no-pager` if a service fails to start.

If you already have an HTTPS reverse proxy, configure it to pass the original `Host` header and proxy requests to `127.0.0.1:4173`. Flowxy selects its trusted origin from `PUBLIC_ORIGIN`. [Caddy reverse proxy headers](https://caddyserver.com/docs/caddyfile/directives/reverse_proxy#headers)

## 4. Connect n8n Cloud or a separate n8n server

In n8n, import the templates and replace `https://flowxy.example.com` with your own HTTPS origin.

| Workflow | HTTP Request URL | Header Auth value |
| --- | --- | --- |
| [Nightly returns](../workflows/nightly-returns.json) | `https://flowxy.your-domain.com/api/jobs/returns` | `Bearer <SYNC_TOKEN>` |
| [Assistant](../workflows/assistant.json) | `https://flowxy.your-domain.com/api/jobs/ask` | `Bearer <ASSISTANT_TOKEN>` |

Create two separate **Header Auth** credentials in n8n with `Authorization` as the header name. Select each credential on its matching HTTP Request node. n8n only needs the Flowxy job tokens. [n8n HTTP Request credentials](https://docs.n8n.io/integrations/builtin/credentials/httprequest/)

- **Nightly returns**. Set the workflow timezone and preferred hour, run **Manual Trigger**, and confirm a new refresh timestamp in Flowxy Settings. Publish the workflow and check its first scheduled execution.
- **Assistant**. In the calling workflow, add **Execute Sub-workflow**, choose **Flowxy assistant**, and pass one `question` string. Test with “Which SKUs had the most processed returns this month?” Confirm the JSON response has `type: returns`. The caller can use the result for internal review.

An enabled endpoint returns `401` when called without its token. You can check that boundary with `curl -i -X POST https://flowxy.your-domain.com/api/jobs/returns`. A `404` with `job_disabled` means the corresponding token is blank in Flowxy’s configuration. If n8n gets a connection error, verify public DNS, HTTPS, and port 443 from outside the hosting network. When n8n and Flowxy are on different hosts, use the HTTPS hostname in both templates.

Restart Flowxy with `sudo systemctl restart flowxy` after changing its configuration. When rotating a workflow token, update its n8n credential too. Back up `.env` and `data/` using the [backup steps](INTEGRATION.md#7-keep-it-running).
