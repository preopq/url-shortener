# 🔗 SnipLink — URL Shortener SaaS

A complete, sellable URL shortener in the style of TinyURL: landing page,
accounts, Free / Pro / Business / Enterprise plans, card payments, per-link
analytics, geo redirects, and an admin panel where the owner oversees every
user and link.

Zero dependencies. Node 18+. One command to run: `npm start`.

## Features

**Everyone**
- Shorten links instantly from the landing page (guest mode)
- Clean short links with fast redirects

| Plan | Price (USD) | Links/month | Highlights |
|---|---|---|---|
| **Free** | $0 | 25 | Basic shortening, basic click counts, standard QR codes, links never expire |
| **Pro** | $7/month · $70/year | 500 | Custom aliases, advanced analytics, QR customisation, UTM builder, CSV exports, password/expiry/click limits, A/B rotation, link-in-bio, broken-link alerts |
| **Business** | $19/month · $190/year | Unlimited | Everything in Pro, plus custom domains, bulk shortening, team accounts, advanced targeting (geo + device redirects), API access, link scheduling |
| **Enterprise** | Custom (support@sniplink.xyz) | Higher limits | Dedicated support, advanced security, custom integrations, team permissions |

Existing Premium subscribers are grandfathered onto Business for the
remainder of their paid period.

**Accounts**
- Sign up, log in, log out, forgot-password with emailed reset link
- Passwords hashed with scrypt (Node) / PBKDF2 (Worker), sessions in httpOnly
  cookies with an `Authorization: Bearer <sessionToken>` fallback (the app
  stores the token in localStorage; auth endpoints return `sessionToken`)
  so sign-in survives browsers — notably iOS Safari — dropping cookies
- Optional TOTP two-factor authentication + suspicious-login email alerts
  (see "Account security" below)
- Settings page: log out, plus delete account (danger zone — type DELETE
  plus password and/or 2FA code; removes links, bio, custom domains and
  team memberships; admin accounts cannot self-delete)

**Payments**
- Stripe Checkout (USD, worldwide cards) and Paystack built in
- Webhooks + return-URL verification both activate Pro/Business automatically
  (Enterprise is custom-priced and set up via support@sniplink.xyz)

**Admin panel** (owner only)
- Overview: users, paid (Pro/Business/Enterprise) users, links, clicks, revenue, recent payments
- Every user: plan, link count, clicks — grant/revoke Pro/Business, ban/unban
- Every link: owner, destination, clicks — ban/unban/delete

## Quick start

```bash
npm start          # http://localhost:3000
npm test           # full smoke test suite
```

1. Set `ADMIN_EMAIL=you@example.com` before first run.
2. Sign up with that email — you become admin + Business automatically.
3. Open **Admin** in the top nav to oversee users and links.

## Deploy it (sellable setup)

Accounts, payments and analytics need the backend, so deploy the Node app —
GitHub Pages alone only serves the static landing page. Render blueprint included:

1. Push this repo to GitHub.
2. On [Render](https://render.com): **New → Blueprint**, select the repo.
   `render.yaml` provisions the service with a persistent disk for the database.
3. Set the environment variables below in the Render dashboard.
4. Point your domain (e.g. `go.yourdomain.com`) at the service and set `BASE_URL`.

A `Dockerfile` is included for any other host (Railway, Fly.io, a VPS…).

### Environment variables

| Variable | Purpose |
|---|---|
| `ADMIN_EMAIL` | This email becomes admin + Business on sign-up |
| `BASE_URL` | Public URL, e.g. `https://go.example.com` (used in emails/checkout) |
| `STRIPE_SECRET_KEY` | Enables Stripe checkout (USD) |
| `STRIPE_WEBHOOK_SECRET` | Verifies Stripe webhooks → point Stripe at `POST /api/webhooks/stripe` |
| `PAYSTACK_SECRET_KEY` | Enables Paystack checkout; webhook → `POST /api/webhooks/paystack` |
| `RESEND_API_KEY` + `MAIL_FROM` | Sends password-reset emails via Resend |
| `GOOGLE_CLIENT_ID` + `GOOGLE_CLIENT_SECRET` | Enables "Continue with Google" sign-in |
| `GEO_LOOKUP=1` | IP-geolocation fallback when no CDN geo headers |
| `FREE_LINK_LIMIT` | Free links per month (default 25) |
| `PRO_LINK_LIMIT` | Pro links per month (default 500; Business is unlimited) |
| `ALLOW_DEV_RESET_LINK=1` | Local dev only: return reset link in API response |

**Getting paid:** create a [Stripe](https://stripe.com) and/or
[Paystack](https://paystack.com) account, copy the secret keys into the env
vars, and add the webhook URLs above in each dashboard. Until keys are set,
the pricing page still shows, and checkout returns a clear "not configured"
message. You can also grant Pro or Business manually from the admin panel
(e.g. for bank-transfer customers). Enterprise is custom-priced — arrange it
via support@sniplink.xyz and grant it manually.

**Google sign-in:** in [Google Cloud Console](https://console.cloud.google.com/apis/credentials)
create an OAuth client ID (Web application), add authorised redirect URI
`https://YOUR-DOMAIN/api/auth/google/callback`, then set `GOOGLE_CLIENT_ID`
and `GOOGLE_CLIENT_SECRET`. The "Continue with Google" button appears on the
login/sign-up pages automatically. Google accounts are matched by email, so
existing users keep their links. The OAuth callback redirects to
`/login?google=1#session=<token>&next=/dashboard` (fragment, never sent to
the server) and the app exchanges the token via `POST /api/auth/session`
same-origin to re-set the session cookie — this keeps sign-in working on
iOS Safari, which may discard cookies set on the cross-site redirect chain.
`GET /api/me` also refreshes the session cookie on each load. As a further
fallback, password login, sign-up verification, 2FA login and
`POST /api/auth/session` return `sessionToken` in JSON; the app stores it
in localStorage (`sniplink-session-token`) and sends
`Authorization: Bearer <token>` on API calls, so authentication does not
depend solely on cookies. Logout deletes the session presented by cookie
and/or bearer token and clears the stored token.

## API

```bash
# Register / login (session cookie; response also returns sessionToken
# for Authorization: Bearer fallback)
curl -X POST localhost:3000/api/auth/register -H 'Content-Type: application/json' \
  -d '{"name":"Ada","email":"ada@example.com","password":"password123"}'

# Create a link (Business API key: custom alias + geo redirects;
# custom aliases alone are Pro, geo/device targeting and API access are Business)
curl -X POST localhost:3000/api/links -H 'Content-Type: application/json' \
  -H 'x-api-key: snip_…' \
  -d '{"url":"https://example.com/global","alias":"promo",
       "geoRedirects":{"NG":"https://example.com/nigeria",
                       "NG/Lagos":"https://example.com/lagos",
                       "GH":"https://example.com/ghana"}}'

# Stats
curl localhost:3000/api/my/links/promo/stats -H 'x-api-key: snip_…'
```

Geo rules: most specific match wins — city → region → country → continent → default.

### Plan-gated features and endpoints

- **Team accounts (Business; team permissions on Enterprise):** the account
  owner invites members to work with the team's links from the dashboard/API;
  Enterprise adds finer-grained team permissions.
- **Link scheduling (Business):** set activation/deactivation times on link
  create/edit so a link starts or stops redirecting at a scheduled time.
- **UTM builder (Pro):** build `utm_source` / `utm_medium` / `utm_campaign`
  tags onto a destination from the dashboard/API; UTM values are parsed into
  advanced analytics.
- **CSV exports (Pro):** export links and click analytics as CSV from the
  dashboard/API.
- **QR codes (standard on Free, customisation on Pro):** `GET /api/qr/<alias>`
  returns a standard QR code on Free; Pro adds QR customisation options
  (e.g. colours/size) on the same endpoint.

## Project structure

```
index.html   App shell (landing, pricing, auth, dashboard, admin)
app.js       Frontend (hash routing, no build step)
styles.css   Sky blue & carton theme
server.js    Backend: auth, plans, payments, analytics, admin (zero deps)
404.html     Clean-link redirect for static hosting
links.json   Published clean links for GitHub Pages mode
render.yaml  One-click Render deploy with persistent disk
test/        Smoke tests (auth, plan gates, geo, admin bans…)
```

Data lives in `data/links-db.json`. That's fine for launch; when you outgrow
it, swap the JSON store for Postgres — all access goes through `persist()`.

## Licence

MIT.

## Safety, custom domains, device/A-B/bio (Dec 2026 upgrade)

- **Destination safety:** every create/edit/guest/bulk/API destination is checked.
  Local rules always block private/localhost/IP-literal hosts, embedded credentials,
  other-shortener loops (including SnipLink itself) and obvious phishing patterns.
  External checks: Google Safe Browsing when `SAFE_BROWSING_API_KEY` is set, plus a
  URLhaus host blocklist check (free, no key). External checks use a 2.5s timeout and
  **fail open** if the list is unreachable, so an outage there cannot break shortening;
  local rules still apply. `DISABLE_EXTERNAL_SAFETY_CHECKS=1` skips external checks
  (tests/local dev only — never set in production).
- **Rate limits:** guest shorten 10/hour + 30/day per IP; link creation 120/hour per
  account; bulk 20/hour; domain requests 20/hour; abuse reports 10/hour per IP
  (plus existing auth limits). Note: Worker rate-limit buckets are per-isolate
  in-memory, so limits are approximate under Cloudflare scaling.
- **Real paths:** `/pricing`, `/features`, `/login`, `/signup`, `/dashboard`,
  `/admin` etc. serve the SPA; old `#/…` hash links still work and are rewritten.
  The homepage HTML is pre-rendered with hero/features/pricing/FAQ for crawlers.
- **Trust pages:** `/privacy` (cookies + 12-month/1,000-event click retention),
  `/terms`, `/refund`, `/report-abuse` (form posts to `POST /api/report-abuse`,
  stored in D1 `abuse_reports`; admin: `GET /api/admin/abuse-reports`).
  Public support contact is support@sniplink.xyz (mailbox/forwarding must exist).
- **Custom domains (Business):** `POST /api/domains` returns a TXT ownership record
  (`_sniplink.<domain>` = `sniplink-verify=<token>`); `POST /api/domains/<domain>/verify`
  checks it via DNS-over-HTTPS. Verified domains can be attached to links
  (`customDomain` on create/edit) and the Worker only resolves a link on a custom
  host when that host is verified and the link uses it. The domain must CNAME to
  sniplink.xyz **and** be activated as a Cloudflare custom hostname for the Worker
  before traffic reaches it — DNS verification alone does not route traffic.
  Aliases remain globally unique across domains.
- **Device redirects (Business, advanced targeting with geo redirects):** `deviceRedirects: {android, ios, desktop}` on
  create/edit; device match wins over geo, then A/B, then default.
  `openInBrowser: true` (any plan) shows an "open in Chrome/Safari" interstitial
  for in-app browsers (Facebook/Instagram/TikTok/etc.).
- **A/B rotation (Pro):** `abVariantUrl` + `abWeight` (% to variant B);
  variant is recorded in click events and shown as `byVariant` in stats.
- **Link-in-bio (Pro):** claim a username via `POST /api/bio`; public page at
  `/bio/<username>` listing chosen links.
- **Broken-link alerts + retention:** Worker cron trigger (`17 3 * * *` UTC in
  wrangler.toml) runs daily: prunes click events older than 12 months, HEAD/GET
  checks Pro/Business destinations, records `health` on the link and emails the owner
  once when a link newly breaks. Node mirror runs the same check daily via interval.

## Account security: 2FA + suspicious-login alerts

**Two-factor authentication (TOTP, RFC 6238)** — every account owner can turn
it on from the dashboard **Account security** section (all plans):

- `GET /api/account/2fa` — status: enabled/pending, backup codes remaining,
  last sign-in and recognised sign-in contexts.
- `POST /api/account/2fa/setup` — creates a pending secret and returns the
  manual setup key + `otpauth://` URI for authenticator apps (Google
  Authenticator, Authy, 1Password…). The secret is never sent to a third-party
  QR service; enter the key manually or open the setup link on your phone.
  Setup keys expire after 30 minutes.
- `POST /api/account/2fa/enable {code}` — verifies a 6-digit code, enables 2FA
  and returns **8 one-time backup codes** (shown once; only hashes are stored).
- `POST /api/account/2fa/disable {password}` or `{code}` — turns 2FA off
  (password, authenticator code or backup code).
- Login: password or Google sign-in for a 2FA account returns
  `{requires2fa:true, challenge}` (Google redirects to `/login?challenge=…`)
  instead of a session. Complete it with
  `POST /api/auth/login/2fa {challenge, code}` — TOTP (±1 step window) or a
  backup code (consumed). Challenges are hashed at rest, expire in 5 minutes,
  allow 5 attempts, and the endpoint is rate-limited. 2FA settings require a
  browser session — API keys cannot change them.

**Suspicious-login notifications** — each successful sign-in records a login
context (country/city/region, device/browser/OS, hashed IP fingerprint, last
seen; capped at 20 per account, raw IPs never stored). If a later sign-in
comes from a **new country** or a **new device/browser combination**, the
account owner is emailed “New sign-in to SnipLink” via Resend with the time,
location, device/browser, masked IP (e.g. `9.8.x.x`) and sign-in method, plus
password-reset / enable-2FA advice. The first recorded sign-in never alerts.
Security emails are also sent when the password is reset and when 2FA is
turned on or off. Alerting is fail-open: email problems never block sign-in.
The dashboard Account security section shows the last sign-in and recognised
contexts. Support: support@sniplink.xyz.
