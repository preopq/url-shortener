"use strict";
/**
 * SnipLink backend — zero dependencies, Node 18+.
 * Run: npm start   (PORT env var, default 3000)
 * Data is stored in data/links-db.json (created automatically).
 * Set ADMIN_TOKEN to require a bearer token for creating/deleting links.
 * Analytics: every redirect records geo (country/region/city), referrer,
 * UTM tags, device/browser and language. Geo comes from CDN headers
 * (Cloudflare/Vercel) when present; set GEO_LOOKUP=1 to fall back to an
 * IP-geolocation lookup. Raw IPs are never stored — only a salted hash,
 * used to count unique visitors. Set ANALYTICS=off to disable collection.
 */
const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");

const PORT = Number(process.env.PORT) || 3000;
const ADMIN_TOKEN = process.env.ADMIN_TOKEN || "";
const ANALYTICS = process.env.ANALYTICS !== "off";
const GEO_LOOKUP = process.env.GEO_LOOKUP === "1";
const IP_SALT = process.env.IP_SALT || ADMIN_TOKEN || "sniplink";
const MAX_EVENTS = 1000;
const ROOT = __dirname;
const DB_FILE = process.env.DB_FILE || path.join(ROOT, "data", "links-db.json");
const RESERVED = new Set(["index", "404", "links", "app", "styles", "api", "admin", "health"]);
const MIME = { ".html": "text/html; charset=utf-8", ".css": "text/css",
  ".js": "text/javascript", ".json": "application/json", ".svg": "image/svg+xml" };

let db = { links: {} };
try { db = JSON.parse(fs.readFileSync(DB_FILE, "utf8")); } catch { /* first run */ }
if (!db.links) db.links = {};

function persist() {
  fs.mkdirSync(path.dirname(DB_FILE), { recursive: true });
  fs.writeFileSync(DB_FILE, JSON.stringify(db, null, 2));
}

function sendJson(res, status, body) {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(body));
}

function validUrl(raw) {
  let value = String(raw || "").trim();
  if (!/^[a-z][a-z0-9+.-]*:/i.test(value)) value = "https://" + value;
  const url = new URL(value);
  if (!["http:", "https:"].includes(url.protocol)) throw new Error("Only http/https URLs are allowed.");
  if (!url.hostname.includes(".")) throw new Error("Enter a complete web address.");
  return url.href;
}

function randomAlias() {
  const chars = "abcdefghjkmnpqrstuvwxyz23456789";
  for (;;) {
    let alias = "";
    for (const b of crypto.randomBytes(6)) alias += chars[b % chars.length];
    if (!db.links[alias]) return alias;
  }
}

// Simple per-IP rate limit for link creation: 30/hour.
const hits = new Map();
function rateLimited(ip) {
  const now = Date.now();
  const recent = (hits.get(ip) || []).filter((t) => now - t < 3_600_000);
  recent.push(now);
  hits.set(ip, recent);
  return recent.length > 30;
}

function authorised(req) {
  return !ADMIN_TOKEN || req.headers.authorization === `Bearer ${ADMIN_TOKEN}`;
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on("data", (c) => { size += c.length; if (size > 16_384) reject(new Error("Body too large")); else chunks.push(c); });
    req.on("end", () => {
      try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks)) : {}); }
      catch { reject(new Error("Invalid JSON")); }
    });
    req.on("error", reject);
  });
}

function clientIp(req) {
  const forwarded = req.headers["x-forwarded-for"];
  if (forwarded) return String(forwarded).split(",")[0].trim();
  return req.socket.remoteAddress || "";
}

function headerGeo(req) {
  const h = req.headers;
  const pick = (...names) => {
    for (const name of names) if (h[name]) {
      try { return decodeURIComponent(String(h[name])); } catch { return String(h[name]); }
    }
    return null;
  };
  return {
    country: pick("cf-ipcountry", "x-vercel-ip-country", "x-country-code", "x-geo-country"),
    region: pick("cf-region", "cf-region-code", "x-vercel-ip-country-region", "x-geo-region"),
    city: pick("cf-ipcity", "x-vercel-ip-city", "x-geo-city"),
    latitude: pick("cf-iplatitude", "x-vercel-ip-latitude"),
    longitude: pick("cf-iplongitude", "x-vercel-ip-longitude"),
    continent: pick("cf-ipcontinent", "x-vercel-ip-continent", "x-geo-continent"),
  };
}

const geoCache = new Map();
async function lookupGeo(ip) {
  if (!GEO_LOOKUP || !ip || /^(127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|::1|::ffff:127\.)/.test(ip)) return {};
  if (geoCache.has(ip)) return geoCache.get(ip);
  try {
    const res = await fetch(`https://ipwho.is/${encodeURIComponent(ip)}`,
      { signal: AbortSignal.timeout(900) });
    const data = await res.json();
    const geo = data && data.success ? {
      country: data.country_code || data.country || null,
      region: data.region || null,
      city: data.city || null,
      latitude: data.latitude ?? null,
      longitude: data.longitude ?? null,
      continent: data.continent_code || null,
    } : {};
    geoCache.set(ip, geo);
    return geo;
  } catch { return {}; }
}

function parseUserAgent(ua) {
  const s = String(ua || "");
  const device = /ipad|tablet/i.test(s) ? "Tablet"
    : /mobile|iphone|android/i.test(s) ? "Mobile" : "Desktop";
  const browser = /edg\//i.test(s) ? "Edge"
    : /opr\/|opera/i.test(s) ? "Opera"
    : /chrome|crios/i.test(s) ? "Chrome"
    : /firefox|fxios/i.test(s) ? "Firefox"
    : /safari/i.test(s) ? "Safari" : "Other";
  const os = /windows/i.test(s) ? "Windows"
    : /iphone|ipad|ios/i.test(s) ? "iOS"
    : /android/i.test(s) ? "Android"
    : /mac os|macintosh/i.test(s) ? "macOS"
    : /linux/i.test(s) ? "Linux" : "Other";
  return { device, browser, os };
}

/**
 * Geo-redirect rules. Canonical form (array):
 *   [{ "country": "NG", "url": "https://…" },
 *    { "country": "NG", "region": "Lagos", "url": "https://…" },
 *    { "country": "NG", "region": "Lagos", "city": "Ikeja", "url": "https://…" },
 *    { "continent": "AF", "url": "https://…" }]
 * Also accepted as a map: { "NG": url, "NG/Lagos": url, "NG/Lagos/Ikeja": url,
 *                           "continent:AF": url }
 * Most specific match wins: city > region > country > continent > default URL.
 */
function normaliseGeoRedirects(input) {
  if (input == null) return [];
  let rules = [];
  if (Array.isArray(input)) {
    rules = input.map((r) => ({ country: r.country, region: r.region,
      city: r.city, continent: r.continent, url: r.url }));
  } else if (typeof input === "object") {
    for (const [key, value] of Object.entries(input)) {
      if (/^continent:/i.test(key)) {
        rules.push({ continent: key.split(":")[1], url: value });
      } else {
        const [country, region, city] = key.split("/");
        rules.push({ country, region, city, url: value });
      }
    }
  } else throw new Error("geoRedirects must be an array or an object.");

  if (rules.length > 100) throw new Error("Too many geo-redirect rules (max 100).");
  return rules.map((rule) => {
    const clean = { url: validUrl(rule.url) };
    if (rule.country) {
      clean.country = String(rule.country).trim().toUpperCase();
      if (!/^[A-Z]{2}$/.test(clean.country)) throw new Error(`Invalid country code: ${rule.country}`);
    }
    if (rule.continent) {
      clean.continent = String(rule.continent).trim().toUpperCase();
      if (!/^[A-Z]{2}$/.test(clean.continent)) throw new Error(`Invalid continent code: ${rule.continent}`);
    }
    if (rule.region) clean.region = String(rule.region).trim().slice(0, 80);
    if (rule.city) clean.city = String(rule.city).trim().slice(0, 80);
    if (!clean.country && !clean.continent && !clean.region && !clean.city)
      throw new Error("Each geo rule needs a country, region, city or continent.");
    return clean;
  });
}

function ruleLabel(rule) {
  if (!rule) return "Default";
  return [rule.continent ? `continent:${rule.continent}` : null,
    rule.country, rule.region, rule.city].filter(Boolean).join("/");
}

function resolveDestination(link, geo) {
  const eq = (a, b) => a && b && String(a).toLowerCase() === String(b).toLowerCase();
  let best = null;
  for (const rule of link.geoRedirects || []) {
    if (rule.country && !eq(rule.country, geo.country)) continue;
    if (rule.continent && !eq(rule.continent, geo.continent)) continue;
    if (rule.region && !eq(rule.region, geo.region)) continue;
    if (rule.city && !eq(rule.city, geo.city)) continue;
    const score = (rule.city ? 8 : 0) + (rule.region ? 4 : 0)
      + (rule.country ? 2 : 0) + (rule.continent ? 1 : 0);
    if (!best || score > best.score) best = { rule, score };
  }
  return best
    ? { url: best.rule.url, matchedRule: ruleLabel(best.rule) }
    : { url: link.url, matchedRule: "Default" };
}

async function getGeo(req, link) {
  let geo = headerGeo(req);
  const needsGeo = ANALYTICS || (link && (link.geoRedirects || []).length > 0);
  if (needsGeo && !geo.country) geo = { ...geo, ...(await lookupGeo(clientIp(req))) };
  return geo;
}

async function recordClick(req, url, link, geo, destination) {
  link.clicks = (link.clicks || 0) + 1;
  link.lastClickAt = Date.now();
  if (!ANALYTICS) return;

  const ip = clientIp(req);

  const referrer = String(req.headers.referer || req.headers.referrer || "").slice(0, 500);
  let referrerHost = "Direct";
  try { if (referrer) referrerHost = new URL(referrer).hostname; } catch { /* keep Direct */ }

  const event = {
    at: new Date().toISOString(),
    country: geo.country || "Unknown",
    region: geo.region || null,
    city: geo.city || null,
    latitude: geo.latitude ?? null,
    longitude: geo.longitude ?? null,
    continent: geo.continent || null,
    destination: destination ? destination.url : link.url,
    matchedRule: destination ? destination.matchedRule : "Default",
    referrer: referrer || null,
    referrerHost,
    utmSource: url.searchParams.get("utm_source"),
    utmMedium: url.searchParams.get("utm_medium"),
    utmCampaign: url.searchParams.get("utm_campaign"),
    ...parseUserAgent(req.headers["user-agent"]),
    language: String(req.headers["accept-language"] || "").split(",")[0] || null,
    visitor: ip ? crypto.createHash("sha256").update(IP_SALT + ip).digest("hex").slice(0, 16) : null,
  };
  link.events = link.events || [];
  link.events.push(event);
  if (link.events.length > MAX_EVENTS) link.events.splice(0, link.events.length - MAX_EVENTS);
}

function summarise(link) {
  const events = link.events || [];
  const countBy = (key) => {
    const counts = {};
    for (const e of events) {
      const value = e[key] || "Unknown";
      counts[value] = (counts[value] || 0) + 1;
    }
    return Object.entries(counts)
      .map(([value, clicks]) => ({ value, clicks }))
      .sort((a, b) => b.clicks - a.clicks);
  };
  return {
    url: link.url,
    clicks: link.clicks || 0,
    uniqueVisitors: new Set(events.map((e) => e.visitor).filter(Boolean)).size,
    createdAt: link.createdAt || null,
    lastClickAt: link.lastClickAt || null,
    byCountry: countBy("country"),
    byRegion: countBy("region"),
    byCity: countBy("city"),
    byReferrer: countBy("referrerHost"),
    byUtmSource: countBy("utmSource"),
    byUtmCampaign: countBy("utmCampaign"),
    geoRedirects: link.geoRedirects || [],
    byDestination: countBy("destination"),
    byMatchedRule: countBy("matchedRule"),
    byDevice: countBy("device"),
    byBrowser: countBy("browser"),
    byOs: countBy("os"),
    recentClicks: events.slice(-50).reverse(),
  };
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  const pathname = decodeURIComponent(url.pathname);

  try {
    if (pathname === "/health") return sendJson(res, 200, { ok: true });

    if (pathname === "/api/shorten" && req.method === "POST") {
      if (!authorised(req)) return sendJson(res, 401, { error: "Unauthorised" });
      if (rateLimited(req.socket.remoteAddress)) return sendJson(res, 429, { error: "Too many links. Try again later." });
      const body = await readBody(req);
      const target = validUrl(body.url);
      let alias = String(body.alias || "").trim().toLowerCase();
      if (alias) {
        if (!/^[a-z0-9][a-z0-9_-]{0,39}$/.test(alias)) return sendJson(res, 400, { error: "Invalid alias." });
        if (RESERVED.has(alias)) return sendJson(res, 400, { error: "That alias is reserved." });
        if (db.links[alias] && db.links[alias].url !== target)
          return sendJson(res, 409, { error: "Alias already taken." });
      } else alias = randomAlias();

      const expiresAt = body.expiresAt ? Date.parse(body.expiresAt) : null;
      if (body.expiresAt && Number.isNaN(expiresAt))
        return sendJson(res, 400, { error: "Invalid expiresAt date." });

      const geoRedirects = normaliseGeoRedirects(body.geoRedirects ?? body.geo);
      db.links[alias] = db.links[alias] || { url: target, clicks: 0, createdAt: Date.now() };
      db.links[alias].url = target;
      db.links[alias].expiresAt = expiresAt;
      db.links[alias].geoRedirects = geoRedirects;
      persist();
      const origin = `${req.headers["x-forwarded-proto"] || "http"}://${req.headers.host}`;
      return sendJson(res, 201, { alias, url: target, geoRedirects,
        shortUrl: `${origin}/${alias}` });
    }

    if (pathname === "/api/links" && req.method === "GET") {
      if (!authorised(req)) return sendJson(res, 401, { error: "Unauthorised" });
      return sendJson(res, 200, { links: db.links });
    }

    const statsMatch = pathname.match(/^\/api\/stats\/([a-z0-9_-]+)$/i);
    if (statsMatch && req.method === "GET") {
      if (!authorised(req)) return sendJson(res, 401, { error: "Unauthorised" });
      const alias = statsMatch[1].toLowerCase();
      if (!db.links[alias]) return sendJson(res, 404, { error: "Not found" });
      return sendJson(res, 200, { alias, ...summarise(db.links[alias]) });
    }

    const deleteMatch = pathname.match(/^\/api\/links\/([a-z0-9_-]+)$/i);
    if (deleteMatch && req.method === "DELETE") {
      if (!authorised(req)) return sendJson(res, 401, { error: "Unauthorised" });
      const alias = deleteMatch[1].toLowerCase();
      if (!db.links[alias]) return sendJson(res, 404, { error: "Not found" });
      delete db.links[alias]; persist();
      return sendJson(res, 200, { deleted: alias });
    }

    // Static files (whitelist, no directory traversal)
    const staticFiles = { "/": "index.html", "/index.html": "index.html",
      "/styles.css": "styles.css", "/app.js": "app.js", "/links.json": "links.json" };
    if (staticFiles[pathname]) {
      const file = path.join(ROOT, staticFiles[pathname]);
      res.writeHead(200, { "Content-Type": MIME[path.extname(file)] || "text/plain" });
      return res.end(fs.readFileSync(file));
    }

    // Short-link redirect: /<alias>
    const alias = pathname.slice(1).toLowerCase();
    const link = db.links[alias];
    if (link && /^[a-z0-9][a-z0-9_-]*$/.test(alias)) {
      if (link.expiresAt && Date.now() > link.expiresAt)
        return sendJson(res, 410, { error: "This link has expired." });
      const geo = await getGeo(req, link);
      const destination = resolveDestination(link, geo);
      await recordClick(req, url, link, geo, destination);
      persist();
      res.writeHead(302, { Location: destination.url, "Cache-Control": "no-store" });
      return res.end();
    }

    res.writeHead(404, { "Content-Type": MIME[".html"] });
    return res.end(fs.readFileSync(path.join(ROOT, "404.html")));
  } catch (err) {
    return sendJson(res, 400, { error: err.message || "Bad request" });
  }
});

if (require.main === module) {
  server.listen(PORT, () => console.log(`SnipLink running on http://localhost:${PORT}`));
}
module.exports = server;
