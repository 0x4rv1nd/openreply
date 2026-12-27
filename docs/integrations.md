# API and MCP

Workspace owners and admins can create keys at **API & MCP** (`/integrations`).
The UI offers 30, 60 or 90 days (default: 30). The API accepts whole days from
1 to 90. Existing keys are never extended. Copy the token at creation; only its
SHA-256 hash is stored. Revocation takes effect on subsequent authenticated requests.
Use HTTPS and never put a token in a URL, source control, screenshots or prompts.
Keys belong to the workspace, not their creator, and remain valid until expiry,
revocation or workspace deletion. Review keys when team members leave.

Apply migrations and regenerate Prisma before starting the new web version:

```sh
npm run db:migrate
npm run db:generate
```

The additive migration only creates `ServiceKey`; it does not change campaigns,
authentication providers or worker behavior. `REDIS_URL` is required for service
requests. Each key allows 120 requests per fixed 60-second window. Redis failures
reject requests with 503 instead of disabling the limiter.

## MCP clients

Connect to `https://YOUR-DOMAIN/api/mcp` using Streamable HTTP and a custom header:

```text
Authorization: Bearer <service-key>
```

There is no OAuth server, dynamic client registration or token in the URL.
In Claude, use **No authentication** plus this custom request header **only if
your client offers request headers**. Clients requiring OAuth are not supported.
Never switch to public access to work around a client limitation.

Tools (all read-only; scope `campaigns:read`):

- `list_campaigns`: up to 100 compact campaign summaries, newest first.
- `get_campaign` with `{ "id": "..." }`: settings, ordered `trackedLinks`, and
  `trackedDestinationUrl`, `secondaryDestinationUrl`, `secondaryButtonLabel`.
  Missing links are `[]` / `null`. Link order matches the existing DM worker.
- `get_campaign_stats` with `{ "id": "..." }`: aggregate send outcomes and raw
  link requests. These are **not** unique recipients or CRM conversions.

With scope `messages:read` (opt in when creating the key; it exposes what
customers wrote):

- `list_dm_logs` with optional `{ "since", "status", "campaignId", "limit" }`:
  campaign DM outcomes, newest first, up to 100 (default 50).
- `list_ai_replies` with optional `{ "since", "status", "limit" }`: messages the
  AI replier considered, its reply, and why it sent or held it.

With scope `insights:read`:

- `list_reel_insights` with optional `{ "account", "limit" }` (up to 50 reels per
  account, default 25): live metrics per reel, newest first, refreshed at most
  every 5 minutes.
- `competitor_reels` with `{ "accounts": ["name"], "limit" }` (1 to 10 usernames):
  followers, and public views, likes and comments for the reels among each
  account's latest 50 posts, refreshed at most every 15 minutes. It reads only
  public business and creator accounts. It uses Meta's Business Discovery, which
  needs Facebook Login: connect a Facebook Page that has an Instagram account
  linked, with `instagram_basic`, `instagram_manage_insights` and
  `pages_read_engagement` in the `META_PAGES_CONFIG_ID` login configuration
  (plus `ads_read` if the Page role comes from a business portfolio). Connect the
  Page again after adding a permission.

With scope `posts:write` (opt in; the holder can publish publicly without a
person approving each post in OpenReply):

- `list_publish_targets`: the accounts and Facebook Pages the key may use.
- `create_reel_upload` with `{ "fileName" }`: a one-time link, valid 30 minutes.
  Send the MP4 or MOV with `curl -T video.mp4 "<uploadUrl>"` (up to 300 MB).
- `publish_reel` with `{ "mediaId", "caption", "instagramAccounts",
  "facebookPages", "instagramMode", "scheduledAt" }`: now, or up to 60 days ahead.
  `instagramMode` is `TRIAL`, `TRIAL_AUTO` or `NORMAL`. One upload makes one post,
  so repeating a call cannot post twice.
- `list_posts`: status, links and errors. `cancel_post`: only while `SCHEDULED`.

Such a key must name its Instagram accounts, and reaches only the Facebook Pages
chosen when it was created. The upload link stops working if the key is revoked.

A key can be limited to chosen Instagram accounts (`instagramAccountIds`), which
applies to every tool except `competitor_reels`, which reads public data. The API & MCP page always sets it, and can change the
accounts of an existing key. A key with no list reads the whole workspace.

`since` is an ISO date-time. Both tools are read-only and workspace-scoped.

Example safe verification: ask your client to list campaigns, then read one
campaign's destination URLs without changing anything. No tool can change
campaigns, read account tokens or send messages.

## REST

Use the same Bearer header:

```text
GET /api/v1/campaigns
GET /api/v1/campaigns?id=<campaign-id>
GET /api/v1/campaigns?id=<campaign-id>&stats=1
```

Responses use `{ "data": ... }`. Lists are capped at 100; pagination is not yet
provided. Detail responses use an explicit safe projection: no provider tokens,
report-share secrets, recipient logs or account relations. A campaign outside
the key's workspace returns 404. Invalid/expired/revoked keys return 401, missing
scope returns 403, rate limits return 429. Results are `Cache-Control: no-store`.

Admin key management uses session authentication at `/api/integrations/keys`:
GET lists metadata (never hashes/tokens), POST creates a key, DELETE with `?id=`
revokes it. A supplied Origin must match `NEXTAUTH_URL` (or the request origin).
JSON request bodies are bounded to 64 KiB including streamed/chunked requests.

## Verification

`npm test` includes mocked authentication/route tests. Set `TEST_DATABASE_URL`
to a disposable local PostgreSQL database to also exercise full migrations,
workspace isolation, deterministic link ordering and fixed key expiration.
The DB suites create and remove their own schemas.

For actual HTTP verification, migrate a **disposable local** database, start
the web app with that `DATABASE_URL`, local `REDIS_URL` and loopback
`NEXTAUTH_URL`, then run:

```sh
TEST_BASE_URL=http://127.0.0.1:3317 \
TEST_DATABASE_URL=postgresql://postgres:local-test@127.0.0.1:54456/postgres \
npx tsx scripts/verify-readonly-integrations.ts
```

The script refuses non-loopback URLs, creates dummy fixtures and keys, and
removes its test user/workspace in `finally`. It must never run against a real
deployment, including one tunneled through localhost. No Meta messages are sent.
