# 🔗 SnipLink — URL Shortener SaaS

A complete, sellable URL shortener in the style of TinyURL: landing page,
accounts, Free vs Premium plans, card/Naira payments, per-link analytics,
geo redirects, and an admin panel where the owner oversees every user and link.

Zero dependencies. Node 18+. One command to run: `npm start`.

## Features

**Everyone**
- Shorten links instantly from the landing page (guest mode)
- Clean short links with fast redirects

**Free plan** ($0)
- Account with your own link dashboard
- 25 links/month, basic click counts, links never expire

**Premium plan** ($9/month · $79/year · ₦5,000/month · ₦45,000/year — all configurable)
- Unlimited links + custom aliases
- 🌍 Geo redirects — different destination per country / region / city / continent
- 📊 Full analytics — country, city, referrer, UTM, device, browser, daily trends, unique visitors
- 📱 QR codes · 🔒 password-protected links · expiry dates · click limits
- ⚡ Bulk shortening (100 at once) · 🔑 API access with API keys
- Titles, tags and link editing

**Accounts**
- Sign up, log in, log out, forgot-password with emailed reset link
- Passwords hashed with scrypt, sessions in httpOnly cookies

**Payments**
- Stripe Checkout (USD, worldwide cards) and Paystack (NGN) built in
- Webhooks + return-URL verification both activate Premium automatically

**Admin panel** (owner only)
- Overview: users, premium users, links, clicks, revenue, recent payments
- Every user: plan, link count, clicks — grant/revoke Premium, ban/unban
- Every link: owner, destination, clicks — ban/unban/delete

## Quick start

```bash
npm start          # http://localhost:3000
npm test           # full smoke test suite
```

1. Set `ADMIN_EMAIL=you@example.com` before first run.
2. Sign up with that email — you become admin + Premium automatically.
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
| `ADMIN_EMAIL` | This email becomes admin + Premium on sign-up |
| `BASE_URL` | Public URL, e.g. `https://go.example.com` (used in emails/checkout) |
| `STRIPE_SECRET_KEY` | Enables Stripe checkout (USD) |
| `STRIPE_WEBHOOK_SECRET` | Verifies Stripe webhooks → point Stripe at `POST /api/webhooks/stripe` |
| `PAYSTACK_SECRET_KEY` | Enables Paystack checkout (NGN); webhook → `POST /api/webhooks/paystack` |
| `RESEND_API_KEY` + `MAIL_FROM` | Sends password-reset emails via Resend |
| `GOOGLE_CLIENT_ID` + `GOOGLE_CLIENT_SECRET` | Enables "Continue with Google" sign-in |
| `GEO_LOOKUP=1` | IP-geolocation fallback when no CDN geo headers |
| `PREMIUM_MONTHLY_USD` / `PREMIUM_YEARLY_USD` | Stripe prices (default 9 / 79) |
| `PREMIUM_MONTHLY_NGN` / `PREMIUM_YEARLY_NGN` | Paystack prices (default 5000 / 45000) |
| `FREE_LINK_LIMIT` | Free links per month (default 25) |
| `ALLOW_DEV_RESET_LINK=1` | Local dev only: return reset link in API response |

**Getting paid:** create a [Stripe](https://stripe.com) and/or
[Paystack](https://paystack.com) account, copy the secret keys into the env
vars, and add the webhook URLs above in each dashboard. Until keys are set,
the pricing page still shows, and checkout returns a clear "not configured"
message. You can also grant Premium manually from the admin panel (e.g. for
bank-transfer customers).

**Google sign-in:** in [Google Cloud Console](https://console.cloud.google.com/apis/credentials)
create an OAuth client ID (Web application), add authorised redirect URI
`https://YOUR-DOMAIN/api/auth/google/callback`, then set `GOOGLE_CLIENT_ID`
and `GOOGLE_CLIENT_SECRET`. The "Continue with Google" button appears on the
login/sign-up pages automatically. Google accounts are matched by email, so
existing users keep their links.

## API

```bash
# Register / login (session cookie)
curl -X POST localhost:3000/api/auth/register -H 'Content-Type: application/json' \
  -d '{"name":"Ada","email":"ada@example.com","password":"password123"}'

# Create a link (Premium: custom alias + geo redirects)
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
- **Custom domains (Premium):** `POST /api/domains` returns a TXT ownership record
  (`_sniplink.<domain>` = `sniplink-verify=<token>`); `POST /api/domains/<domain>/verify`
  checks it via DNS-over-HTTPS. Verified domains can be attached to links
  (`customDomain` on create/edit) and the Worker only resolves a link on a custom
  host when that host is verified and the link uses it. The domain must CNAME to
  sniplink.xyz **and** be activated as a Cloudflare custom hostname for the Worker
  before traffic reaches it — DNS verification alone does not route traffic.
  Aliases remain globally unique across domains.
- **Device redirects (Premium):** `deviceRedirects: {android, ios, desktop}` on
  create/edit; device match wins over geo, then A/B, then default.
  `openInBrowser: true` (any plan) shows an "open in Chrome/Safari" interstitial
  for in-app browsers (Facebook/Instagram/TikTok/etc.).
- **A/B rotation (Premium):** `abVariantUrl` + `abWeight` (% to variant B);
  variant is recorded in click events and shown as `byVariant` in stats.
- **Link-in-bio (Premium):** claim a username via `POST /api/bio`; public page at
  `/bio/<username>` listing chosen links.
- **Broken-link alerts + retention:** Worker cron trigger (`17 3 * * *` UTC in
  wrangler.toml) runs daily: prunes click events older than 12 months, HEAD/GET
  checks Premium destinations, records `health` on the link and emails the owner
  once when a link newly breaks. Node mirror runs the same check daily via interval.
