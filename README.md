# 🔗 SnipLink — URL Shortener

A complete, ready-to-deploy URL shortener. Push it to GitHub, turn on GitHub Pages, and it's live — free, with no server and no database.

## Deploy on GitHub in ~2 minutes

1. Create a new repository on GitHub (for example `url-shortener`). Don't add a README — this project already has one.
2. Upload everything in this folder to the repository (drag-and-drop works), or push with git:

   ```bash
   git init
   git add .
   git commit -m "SnipLink URL shortener"
   git branch -M main
   git remote add origin https://github.com/YOUR-USERNAME/url-shortener.git
   git push -u origin main
   ```

3. In the repo, go to **Settings → Pages → Build and deployment → Source** and choose **GitHub Actions**.
4. Wait for the **Deploy to GitHub Pages** workflow (Actions tab) to finish — about a minute.
5. Your shortener is live at `https://YOUR-USERNAME.github.io/url-shortener/`.

> Tip: name the repo `YOUR-USERNAME.github.io` and it lives at the root: `https://YOUR-USERNAME.github.io/`.

## How links work

GitHub Pages is static hosting, so SnipLink gives you two kinds of link:

| Link type | Example | Setup |
|---|---|---|
| **Instant link** | `…/url-shortener/?r=eyJ1Ijoi…` | None. Works for anyone immediately; the destination travels inside the link. |
| **Clean link** | `…/url-shortener/my-link` | Add one line to `links.json`, commit, done. |

To publish a clean link, add an entry to `links.json`:

```json
{
  "links": {
    "github": "https://github.com",
    "my-link": "https://example.com/a/very/long/page"
  }
}
```

The app generates this entry for you, and the **Download updated links.json** button produces a ready-to-commit file containing all your links. GitHub Pages redeploys automatically on every push, so new clean links go live in about a minute.

### 🌍 Geo redirects

One short link, different destination per location. Add geo rules in the app (country code, optional region/city, destination), or write them directly in `links.json`:

```json
{
  "links": {
    "promo": {
      "url": "https://example.com/global",
      "geo": {
        "NG": "https://example.com/nigeria",
        "NG/Lagos": "https://example.com/lagos",
        "NG/Lagos/Ikeja": "https://example.com/ikeja",
        "GH": "https://example.com/ghana",
        "continent:AF": "https://example.com/africa"
      }
    }
  }
}
```

Most specific match wins: **city → region → country → continent → default URL**. So a visitor in Ikeja gets the Ikeja page, someone elsewhere in Lagos gets the Lagos page, other Nigerians get the Nigeria page, other Africans get the Africa page, and everyone else gets the global page.

Geo redirects work in all three modes: instant links (rules travel inside the link), GitHub Pages clean links (visitor location is looked up in the browser), and the backend (location from CDN headers, or `GEO_LOOKUP=1`).

### Features

- Custom aliases or auto-generated short codes
- Copy-to-clipboard, link history, search, delete
- Export / import your links as JSON
- Works on user sites and project sites, mobile-friendly
- No dependencies, no build step, no tracking

## Optional: full backend with click stats

Want clean links created instantly for everyone, plus click counts and expiry dates? Run the included zero-dependency Node server:

```bash
npm start          # http://localhost:3000
```

API:

```bash
# Create a link
curl -X POST localhost:3000/api/shorten \
  -H 'Content-Type: application/json' \
  -d '{"url":"https://example.com/long/page","alias":"my-link"}'

# Create a geo-redirect link (different destination per country/region/city)
curl -X POST localhost:3000/api/shorten \
  -H 'Content-Type: application/json' \
  -d '{"url":"https://example.com/global","alias":"promo",
       "geoRedirects":{"NG":"https://example.com/nigeria",
                       "NG/Lagos":"https://example.com/lagos",
                       "GH":"https://example.com/ghana",
                       "continent:AF":"https://example.com/africa"}}'

# List links with click counts
curl localhost:3000/api/links

# Full analytics for one link: geo, referrers, UTM, devices
curl localhost:3000/api/stats/my-link

# Delete a link
curl -X DELETE localhost:3000/api/links/my-link
```

### Analytics collected

Every backend redirect records: **country, region and city** (plus coordinates when the CDN provides them), **referrer** (full URL and host, or "Direct"), **UTM source/medium/campaign** from the short link, device, browser, OS, language, timestamp, and a hashed visitor ID for unique-visitor counts. `GET /api/stats/<alias>` returns totals, unique visitors, breakdowns by country/region/city/referrer/UTM/device/browser/OS, and the 50 most recent clicks. The last 1,000 clicks per link are kept.

- Geo data comes from CDN headers (Cloudflare, Vercel) automatically. On a plain host like Render, set `GEO_LOOKUP=1` to fall back to an IP-geolocation lookup.
- Raw IP addresses are never stored — only a salted hash (`IP_SALT`).
- Set `ANALYTICS=off` to collect nothing but the click count.
- Note: GitHub Pages (static) links cannot collect analytics — there's no server to record the click. Analytics needs the backend.

- Set `ADMIN_TOKEN` to require `Authorization: Bearer <token>` for creating, listing and deleting links, and for viewing stats.
- Add `"expiresAt": "2027-01-01"` when creating a link to make it expire.
- Data is stored in `data/links-db.json`.
- Deploy it anywhere Node runs: a `Dockerfile` and a Render blueprint (`render.yaml`) are included. On Render, choose **New → Blueprint** and point it at your repo.

Note: on free/ephemeral hosts the JSON data file can reset on redeploy. For a permanent public service, swap the file store in `server.js` for a hosted database.

## Project structure

```
index.html      Shortener UI
app.js          Shortening, history, import/export
styles.css      Styling (sky blue & carton)
404.html        Clean-link redirect handler for GitHub Pages
links.json      Published clean links — edit this
server.js       Optional backend (API, stats, expiry)
.github/workflows/pages.yml   Auto-deploy to GitHub Pages
```

## Test

```bash
npm test
```

## Licence

MIT — use it, fork it, make it yours.
