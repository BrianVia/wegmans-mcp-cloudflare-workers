# wegmans-mcp-cloudflare-workers

A remote [Model Context Protocol](https://modelcontextprotocol.io/) server for Wegmans, hosted on Cloudflare Workers. It searches products and stores, manages one user's cart, syncs purchase history, and predicts what may be needed next.

One Worker serves a bearer-protected, stateless `/mcp` endpoint. A Durable Object owns the Wegmans session and tokens, while KV stores purchase history. A small job on a home machine does the one step the Worker cannot: signing in through the Wegmans login page.

```text
MCP client ──Bearer──▶ Worker ──▶ Wegmans and Algolia APIs
                         │
                         ├── Durable Object: session cookies, tokens
                         └── KV: purchase history

Home machine ──browser login, when needed──▶ PUT /session
```

## Setup

```sh
npm install
npx wrangler login
npx wrangler kv namespace create DATA     # prints the namespace id
```

Copy `wrangler.jsonc` to `wrangler.local.jsonc` (gitignored) and fill in three values: the custom domain (a hostname on a zone you manage in Cloudflare), the KV namespace id from above, and your default `WEGMANS_STORE` number (use the `find_stores` tool to look it up). Deploy with `WRANGLER_CONFIG=wrangler.local.jsonc npm run deploy` — or edit `wrangler.jsonc` in place if you don't care about keeping those out of git. The custom-domain route creates the DNS record on first deploy.

Your Wegmans customer ID is a UUID assigned to your account. Log into [wegmans.com](https://www.wegmans.com), open DevTools (F12), select the Network tab, find a request to `algolia.net`, and copy the `userToken` value from its request body.

## Deploy

```sh
npm run deploy
npx wrangler secret put WEGMANS_EMAIL
npx wrangler secret put WEGMANS_CUSTOMER_ID
openssl rand -hex 32 | tee /dev/stderr | npx wrangler secret put MCP_BEARER
```

Cart, order, and receipt tools need a signed-in session, which the home login job below provides. Check status with:

```sh
curl -s https://wegmans.example.com/health   # "loginNeeded": false once a session is uploaded
```

## Home login job

The Wegmans login form sits behind a bot wall (Akamai) that answers `403 Access Denied` to scripts and to headless browsers, from any network. So the Worker never sees the password. `home/login.mjs` signs in with an on-screen Chrome, ticks "Keep me signed in", and uploads the two sign-in cookies to `PUT /session`. From then on the Worker gets its own tokens with them (`prompt=none`, then the daily refresh token), and the job is one cheap `GET /session` every 30 minutes that only opens a browser when the Worker reports `loginNeeded`.

Run it on any always-on machine with a residential connection. On Linux without a display:

```sh
sudo apt install xvfb
cd home && npm install && npx patchright install chromium

# ~/.config/wegmans-home.env, mode 0600
WEGMANS_EMAIL=...
WEGMANS_PASSWORD=...
MCP_BEARER=...
WEGMANS_WORKER_URL=https://wegmans.example.com

cp systemd/wegmans-login.* ~/.config/systemd/user/     # edit the paths if the repo lives elsewhere
systemctl --user daemon-reload && systemctl --user enable --now wegmans-login.timer
systemctl --user start wegmans-login && journalctl --user -u wegmans-login -n 5
loginctl enable-linger "$USER"                           # keep the timer running after logout
```

Failed logins back off (25 minutes, then up to 8 hours), because repeated attempts are what get an address blocked. When the session is gone, cart tools answer with an error that says so and names the job.

Then call `sync_purchase_history` once before using the purchase-pattern tools.

## Tools

| Tool | Auth | Description |
|---|---:|---|
| `search_products` | No | Search products, prices, aisles, and ratings |
| `get_product_details` | No | Get one product by ID |
| `browse_category` | No | Browse a department or category |
| `find_stores` | No | Find stores by name, city, state, ZIP, or number |
| `get_my_items` | No | List frequently purchased products from synced history |
| `add_to_cart` | Yes | Add a product to the Wegmans cart |
| `remove_from_cart` | Yes | Remove a product from the cart by ID (whole-cart rewrite without that SKU) |
| `sync_grocery_note` | Yes | Paste a grocery list; adds only what's missing from the cart, preferring products you've bought before (`dry_run` to preview) |
| `get_food_preferences` / `set_food_preferences` | No | A markdown note of your food preferences ("Wegmans brand when available", "no pork", …). Stored in KV and sent to every MCP client as server instructions on connect, so agents respect it without being told. |
| `get_cart` | Yes | View the current cart |
| `sync_purchase_history` | Yes | Sync receipts, online orders, and rankings |
| `get_purchase_patterns` | No | Analyze purchase intervals and urgency |
| `get_shopping_suggestions` | No | Predict items needed soon |
| `get_product_history` | No | Show one product's purchase timeline |

## Raw HTTP

The endpoint uses stateless Streamable HTTP and returns SSE-framed MCP responses.

```sh
curl -s https://wegmans.example.com/mcp -X POST \
  -H 'Authorization: Bearer <MCP_BEARER>' \
  -H 'Content-Type: application/json' \
  -H 'Accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}'
```

## Local development

```sh
cp .dev.vars.example .dev.vars
npm run check
npx wrangler dev
```

Dummy local secrets are enough for `/health`, product search, and authorization checks. Cart calls return an MCP error result until a session is uploaded: point `WEGMANS_WORKER_URL` at `http://localhost:8787` and run `home/login.mjs`.

## Limits and notes

- The Wegmans password stays on the home machine and is typed only into the Wegmans login page. The Worker holds session cookies and tokens.
- `/mcp` and `/session` require `MCP_BEARER`; `/` and `/health` are public.
- One sync runs inline. Cloudflare Workers Paid permits 1,000 subrequests per request; split syncing into Durable Object alarm batches if an account exceeds that order ceiling.
- Product availability, pricing, and aisle locations depend on `WEGMANS_STORE`, which defaults to `133`.

## License

MIT. See [LICENSE](LICENSE).
