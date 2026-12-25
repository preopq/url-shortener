"use strict";
/**
 * SnipLink — sellable URL shortener SaaS. Zero dependencies, Node 18+.
 *
 * Accounts (register / login / forgot password), Free vs Premium plans,
 * Stripe + Paystack checkout, per-link analytics, geo redirects, QR codes,
 * password-protected links, expiry, click limits, bulk shortening, API keys,
 * and an admin panel (ban users / ban links / grant premium).
 *
 * Run: npm start   (PORT env var, default 3000)
 * Data: data/links-db.json (created automatically). For serious scale swap
 * the JSON store for Postgres — every read/write goes through load()/persist().
 *
 * Key environment variables (see README for the full list):
 *   ADMIN_EMAIL            this email becomes admin + premium on sign-up
 *   STRIPE_SECRET_KEY      enables Stripe checkout (USD)
 *   STRIPE_WEBHOOK_SECRET  verifies Stripe webhooks
 *   PAYSTACK_SECRET_KEY    enables Paystack checkout (NGN)
 *   RESEND_API_KEY         sends password-reset email via Resend
 *   MAIL_FROM              sender address for reset email
 *   BASE_URL               public URL, e.g. https://go.example.com
 *   GEO_LOOKUP=1           IP-geolocation fallback when no CDN geo headers
 */
const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");

const PORT = Number(process.env.PORT) || 3000;
const ROOT = __dirname;
const DB_FILE = process.env.DB_FILE || path.join(ROOT, "data", "links-db.json");
const ADMIN_EMAIL = (process.env.ADMIN_EMAIL || "").toLowerCase();
const BASE_URL = (process.env.BASE_URL || "").replace(/\/$/, "");
const GEO_LOOKUP = process.env.GEO_LOOKUP === "1";
const IP_SALT = process.env.IP_SALT || "sniplink";
const MAX_EVENTS = 1000;
const SESSION_DAYS = 30;

const PRICES = {
  monthly: { usd: Number(process.env.PREMIUM_MONTHLY_USD) || 9,
             ngn: Number(process.env.PREMIUM_MONTHLY_NGN) || 5000, days: 30 },
  yearly:  { usd: Number(process.env.PREMIUM_YEARLY_USD) || 79,
             ngn: Number(process.env.PREMIUM_YEARLY_NGN) || 45000, days: 365 },
};
const FREE_LINK_LIMIT = Number(process.env.FREE_LINK_LIMIT) || 25; // per month

const RESERVED = new Set(["index", "404", "links", "app", "styles", "api",
  "admin", "health", "login", "signup", "pricing", "dashboard", "favicon.ico",
  "privacy", "terms", "blog"]);
const MIME = { ".html": "text/html; charset=utf-8", ".css": "text/css",
  ".js": "text/javascript", ".json": "application/json", ".svg": "image/svg+xml",
  ".png": "image/png", ".webmanifest": "application/manifest+json",
  ".xml": "application/xml", ".txt": "text/plain; charset=utf-8" };

// ---------- store ----------
let db = { users: {}, links: {}, sessions: {}, resets: {}, payments: [] };
try {
  const raw = JSON.parse(fs.readFileSync(DB_FILE, "utf8"));
  db = { ...db, ...raw };
} catch { /* first run */ }
db.users = db.users || {}; db.links = db.links || {};
db.sessions = db.sessions || {}; db.resets = db.resets || {};
db.payments = db.payments || [];
db.pendingSignups = db.pendingSignups || {};

function persist() {
  fs.mkdirSync(path.dirname(DB_FILE), { recursive: true });
  const tmp = DB_FILE + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(db, null, 2));
  fs.renameSync(tmp, DB_FILE);
}

// ---------- helpers ----------
const now = () => Date.now();
const id = () => crypto.randomUUID();
const sha256 = (s) => crypto.createHash("sha256").update(s).digest("hex");

function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString("hex");
  const hash = crypto.scryptSync(password, salt, 64).toString("hex");
  return `${salt}:${hash}`;
}
function verifyPassword(password, stored) {
  if (!stored || !stored.includes(":")) return false;
  const [salt, hash] = stored.split(":");
  const candidate = crypto.scryptSync(password, salt, 64);
  return crypto.timingSafeEqual(candidate, Buffer.from(hash, "hex"));
}

function sendJson(res, status, body) {
  res.writeHead(status, { "Content-Type": "application/json",
    "X-Content-Type-Options": "nosniff" });
  res.end(JSON.stringify(body));
}
function fail(res, status, error) { return sendJson(res, status, { error }); }

function validUrl(raw) {
  let value = String(raw || "").trim();
  if (!/^[a-z][a-z0-9+.-]*:/i.test(value)) value = "https://" + value;
  const url = new URL(value);
  if (!["http:", "https:"].includes(url.protocol))
    throw new Error("Only http/https URLs are allowed.");
  if (!url.hostname.includes(".")) throw new Error("Enter a complete web address.");
  return url.href;
}
function validEmail(email) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(String(email || "").trim());
}

function randomAlias() {
  const chars = "abcdefghjkmnpqrstuvwxyz23456789";
  for (;;) {
    let alias = "";
    for (const b of crypto.randomBytes(6)) alias += chars[b % chars.length];
    if (!db.links[alias]) return alias;
  }
}

function parseCookies(req) {
  const out = {};
  for (const part of String(req.headers.cookie || "").split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k) out[k] = decodeURIComponent(v.join("="));
  }
  return out;
}
function sessionCookie(req, token, maxAgeDays) {
  const secure = (req.headers["x-forwarded-proto"] === "https") ? "; Secure" : "";
  return `sniplink_session=${token}; HttpOnly; Path=/; SameSite=Lax; Max-Age=${maxAgeDays * 86400}${secure}`;
}
function createSession(req, res, userId) {
  const token = crypto.randomBytes(32).toString("hex");
  db.sessions[sha256(token)] = { userId, createdAt: now(),
    expiresAt: now() + SESSION_DAYS * 86400000 };
  res.setHeader("Set-Cookie", sessionCookie(req, token, SESSION_DAYS));
}
function currentUser(req) {
  // API key (premium) or session cookie
  const apiKey = req.headers["x-api-key"];
  if (apiKey) {
    const keyHash = sha256(String(apiKey));
    for (const user of Object.values(db.users)) {
      if ((user.apiKeys || []).some((k) => k.hash === keyHash)) return user;
    }
    return null;
  }
  const token = parseCookies(req).sniplink_session;
  if (!token) return null;
  const session = db.sessions[sha256(token)];
  if (!session || session.expiresAt < now()) return null;
  return db.users[session.userId] || null;
}

function isPremium(user) {
  return !!user && (user.role === "admin" ||
    (user.plan === "premium" && (!user.planExpiresAt || user.planExpiresAt > now())));
}
function publicUser(user) {
  if (!user) return null;
  return { id: user.id, name: user.name, email: user.email, role: user.role,
    plan: isPremium(user) ? "premium" : "free",
    planExpiresAt: user.planExpiresAt || null,
    banned: !!user.banned, createdAt: user.createdAt };
}
function findUserByEmail(email) {
  const e = String(email || "").trim().toLowerCase();
  return Object.values(db.users).find((u) => u.email === e) || null;
}

// simple per-IP rate limit buckets: { key: [timestamps] }
const buckets = new Map();
function rateLimited(key, limit, windowMs) {
  const t = now();
  const recent = (buckets.get(key) || []).filter((x) => t - x < windowMs);
  recent.push(t);
  buckets.set(key, recent);
  return recent.length > limit;
}
function clientIp(req) {
  const fwd = req.headers["x-forwarded-for"];
  if (fwd) return String(fwd).split(",")[0].trim();
  return req.socket.remoteAddress || "";
}

function readBody(req, raw = false) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on("data", (c) => { size += c.length;
      if (size > 262144) reject(new Error("Body too large")); else chunks.push(c); });
    req.on("end", () => {
      const buf = Buffer.concat(chunks);
      if (raw) return resolve(buf);
      try { resolve(buf.length ? JSON.parse(buf) : {}); }
      catch { reject(new Error("Invalid JSON")); }
    });
    req.on("error", reject);
  });
}
function originOf(req) {
  return BASE_URL || `${req.headers["x-forwarded-proto"] || "http"}://${req.headers.host}`;
}

// ---------- geo + analytics ----------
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
  if (!GEO_LOOKUP || !ip ||
      /^(127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|::1|::ffff:127\.)/.test(ip)) return {};
  if (geoCache.has(ip)) return geoCache.get(ip);
  try {
    const res = await fetch(`https://ipwho.is/${encodeURIComponent(ip)}`,
      { signal: AbortSignal.timeout(900) });
    const data = await res.json();
    const geo = data && data.success ? {
      country: data.country_code || data.country || null,
      region: data.region || null, city: data.city || null,
      latitude: data.latitude ?? null, longitude: data.longitude ?? null,
      continent: data.continent_code || null,
    } : {};
    geoCache.set(ip, geo);
    return geo;
  } catch { return {}; }
}
async function getGeo(req) {
  let geo = headerGeo(req);
  if (!geo.country) geo = { ...geo, ...(await lookupGeo(clientIp(req))) };
  return geo;
}

function normaliseGeoRedirects(input) {
  if (input == null) return [];
  let rules = [];
  if (Array.isArray(input)) {
    rules = input.map((r) => ({ country: r.country, region: r.region,
      city: r.city, continent: r.continent, url: r.url }));
  } else if (typeof input === "object") {
    for (const [key, value] of Object.entries(input)) {
      if (/^continent:/i.test(key)) rules.push({ continent: key.split(":")[1], url: value });
      else {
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
      if (!/^[A-Z]{2}$/.test(clean.country))
        throw new Error(`Invalid country code: ${rule.country}`);
    }
    if (rule.continent) {
      clean.continent = String(rule.continent).trim().toUpperCase();
      if (!/^[A-Z]{2}$/.test(clean.continent))
        throw new Error(`Invalid continent code: ${rule.continent}`);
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
  return best ? { url: best.rule.url, matchedRule: ruleLabel(best.rule) }
              : { url: link.url, matchedRule: "Default" };
}
function parseUserAgent(ua) {
  const s = String(ua || "");
  return {
    device: /ipad|tablet/i.test(s) ? "Tablet"
      : /mobile|iphone|android/i.test(s) ? "Mobile" : "Desktop",
    browser: /edg\//i.test(s) ? "Edge" : /opr\/|opera/i.test(s) ? "Opera"
      : /chrome|crios/i.test(s) ? "Chrome" : /firefox|fxios/i.test(s) ? "Firefox"
      : /safari/i.test(s) ? "Safari" : "Other",
    os: /windows/i.test(s) ? "Windows" : /iphone|ipad|ios/i.test(s) ? "iOS"
      : /android/i.test(s) ? "Android" : /mac os|macintosh/i.test(s) ? "macOS"
      : /linux/i.test(s) ? "Linux" : "Other",
  };
}
function recordClick(req, url, link, geo, destination) {
  link.clicks = (link.clicks || 0) + 1;
  link.lastClickAt = now();
  const referrer = String(req.headers.referer || req.headers.referrer || "").slice(0, 500);
  let referrerHost = "Direct";
  try { if (referrer) referrerHost = new URL(referrer).hostname; } catch { /* Direct */ }
  const ip = clientIp(req);
  link.events = link.events || [];
  link.events.push({
    at: new Date().toISOString(),
    country: geo.country || "Unknown", region: geo.region || null,
    city: geo.city || null, continent: geo.continent || null,
    latitude: geo.latitude ?? null, longitude: geo.longitude ?? null,
    destination: destination.url, matchedRule: destination.matchedRule,
    referrer: referrer || null, referrerHost,
    utmSource: url.searchParams.get("utm_source"),
    utmMedium: url.searchParams.get("utm_medium"),
    utmCampaign: url.searchParams.get("utm_campaign"),
    ...parseUserAgent(req.headers["user-agent"]),
    language: String(req.headers["accept-language"] || "").split(",")[0] || null,
    visitor: ip ? sha256(IP_SALT + ip).slice(0, 16) : null,
  });
  if (link.events.length > MAX_EVENTS)
    link.events.splice(0, link.events.length - MAX_EVENTS);
}
function summarise(link, full) {
  const events = link.events || [];
  const base = { alias: link.alias, url: link.url, title: link.title || null,
    clicks: link.clicks || 0, createdAt: link.createdAt || null,
    lastClickAt: link.lastClickAt || null };
  if (!full) return { ...base, premiumRequiredFor: "detailed analytics" };
  const countBy = (key) => {
    const counts = {};
    for (const e of events) {
      const value = e[key] || "Unknown";
      counts[value] = (counts[value] || 0) + 1;
    }
    return Object.entries(counts).map(([value, clicks]) => ({ value, clicks }))
      .sort((a, b) => b.clicks - a.clicks);
  };
  const byDay = {};
  for (const e of events) {
    const day = String(e.at).slice(0, 10);
    byDay[day] = (byDay[day] || 0) + 1;
  }
  const now = Date.now();
  const hourMs = 3600000;
  const startHour = Math.floor(now / hourMs) * hourMs - 23 * hourMs;
  const hourly = Array.from({ length: 24 }, (_, i) => ({ t: startHour + i * hourMs, clicks: 0 }));
  let clicksLast24h = 0, clicksLast7d = 0;
  for (const e of events) {
    const t = new Date(e.at).getTime();
    if (!Number.isFinite(t)) continue;
    if (t >= now - 24 * hourMs) clicksLast24h++;
    if (t >= now - 7 * 24 * hourMs) clicksLast7d++;
    const idx = Math.floor((t - startHour) / hourMs);
    if (idx >= 0 && idx < 24) hourly[idx].clicks++;
  }
  return { ...base,
    uniqueVisitors: new Set(events.map((e) => e.visitor).filter(Boolean)).size,
    geoRedirects: link.geoRedirects || [],
    byCountry: countBy("country"), byRegion: countBy("region"),
    byCity: countBy("city"), byReferrer: countBy("referrerHost"),
    byUtmSource: countBy("utmSource"), byUtmCampaign: countBy("utmCampaign"),
    byDestination: countBy("destination"), byMatchedRule: countBy("matchedRule"),
    byDevice: countBy("device"), byBrowser: countBy("browser"),
    byOs: countBy("os"),
    clicksByDay: Object.entries(byDay).map(([day, clicks]) => ({ day, clicks }))
      .sort((a, b) => a.day.localeCompare(b.day)),
    hourly, clicksLast24h, clicksLast7d,
    byContinent: countBy("continent"),
    recentClicks: events.slice(-50).reverse(),
  };
}
function publicLink(req, link) {
  return { alias: link.alias, url: link.url, title: link.title || null,
    tags: link.tags || [], shortUrl: `${originOf(req)}/${link.alias}`,
    clicks: link.clicks || 0, createdAt: link.createdAt,
    expiresAt: link.expiresAt || null, clickLimit: link.clickLimit || null,
    hasPassword: !!link.passwordHash, banned: !!link.banned,
    geoRedirects: link.geoRedirects || [],
    qrUrl: `${originOf(req)}/api/qr/${link.alias}` };
}

// ---------- email ----------
async function sendEmail(to, subject, html) {
  if (!process.env.RESEND_API_KEY) {
    console.log(`[email not configured] To: ${to} Subject: ${subject}`);
    return false;
  }
  const res = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { Authorization: `Bearer ${process.env.RESEND_API_KEY}`,
      "Content-Type": "application/json" },
    body: JSON.stringify({ from: process.env.MAIL_FROM || "SnipLink <onboarding@resend.dev>",
      to, subject, html }),
  });
  return res.ok;
}

// ---------- payments ----------
function activatePremium(user, plan, provider, reference) {
  const days = PRICES[plan].days;
  const start = Math.max(now(), user.planExpiresAt || 0);
  user.plan = "premium";
  user.planExpiresAt = start + days * 86400000;
  db.payments.push({ id: id(), userId: user.id, email: user.email, plan,
    provider, reference, at: now(),
    amount: provider === "paystack" ? PRICES[plan].ngn : PRICES[plan].usd,
    currency: provider === "paystack" ? "NGN" : "USD" });
  persist();
}

async function stripeCheckout(req, user, plan) {
  if (!process.env.STRIPE_SECRET_KEY)
    throw new Error("Stripe is not configured. Set STRIPE_SECRET_KEY.");
  const form = new URLSearchParams({
    mode: "payment",
    success_url: `${originOf(req)}/#/checkout-success?provider=stripe&session_id={CHECKOUT_SESSION_ID}`,
    cancel_url: `${originOf(req)}/#/pricing`,
    customer_email: user.email,
    "line_items[0][quantity]": "1",
    "line_items[0][price_data][currency]": "usd",
    "line_items[0][price_data][unit_amount]": String(PRICES[plan].usd * 100),
    "line_items[0][price_data][product_data][name]":
      `SnipLink Premium (${plan})`,
    "metadata[userId]": user.id, "metadata[plan]": plan,
  });
  const res = await fetch("https://api.stripe.com/v1/checkout/sessions", {
    method: "POST",
    headers: { Authorization: `Bearer ${process.env.STRIPE_SECRET_KEY}`,
      "Content-Type": "application/x-www-form-urlencoded" },
    body: form,
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error?.message || "Stripe checkout failed.");
  return data.url;
}
async function stripeVerify(sessionId) {
  const res = await fetch(
    `https://api.stripe.com/v1/checkout/sessions/${encodeURIComponent(sessionId)}`,
    { headers: { Authorization: `Bearer ${process.env.STRIPE_SECRET_KEY}` } });
  const data = await res.json();
  if (!res.ok || data.payment_status !== "paid") return false;
  const user = db.users[data.metadata?.userId];
  if (!user) return false;
  if (!db.payments.some((p) => p.reference === data.id))
    activatePremium(user, data.metadata.plan || "monthly", "stripe", data.id);
  return true;
}

async function paystackCheckout(req, user, plan) {
  if (!process.env.PAYSTACK_SECRET_KEY)
    throw new Error("Paystack is not configured. Set PAYSTACK_SECRET_KEY.");
  const reference = `snip_${id()}`;
  const res = await fetch("https://api.paystack.co/transaction/initialize", {
    method: "POST",
    headers: { Authorization: `Bearer ${process.env.PAYSTACK_SECRET_KEY}`,
      "Content-Type": "application/json" },
    body: JSON.stringify({ email: user.email,
      amount: PRICES[plan].ngn * 100, reference,
      callback_url: `${originOf(req)}/#/checkout-success?provider=paystack&reference=${reference}`,
      metadata: { userId: user.id, plan } }),
  });
  const data = await res.json();
  if (!res.ok || !data.data?.authorization_url)
    throw new Error(data.message || "Paystack checkout failed.");
  return data.data.authorization_url;
}
async function paystackVerify(reference) {
  const res = await fetch(
    `https://api.paystack.co/transaction/verify/${encodeURIComponent(reference)}`,
    { headers: { Authorization: `Bearer ${process.env.PAYSTACK_SECRET_KEY}` } });
  const data = await res.json();
  if (!res.ok || data.data?.status !== "success") return false;
  const user = db.users[data.data.metadata?.userId];
  if (!user) return false;
  if (!db.payments.some((p) => p.reference === reference))
    activatePremium(user, data.data.metadata.plan || "monthly", "paystack", reference);
  return true;
}

// ---------- link creation with plan gates ----------
function premiumOnly(user, feature) {
  if (!isPremium(user)) {
    const err = new Error(`${feature} is a Premium feature. Upgrade to use it.`);
    err.status = 402; err.code = "PREMIUM_REQUIRED";
    throw err;
  }
}
function createLink(user, body) {
  const target = validUrl(body.url);
  const premium = isPremium(user);
  let alias = String(body.alias || "").trim().toLowerCase();
  if (alias) {
    premiumOnly(user, "Custom aliases");
    if (!/^[a-z0-9][a-z0-9_-]{1,39}$/.test(alias))
      throw new Error("Alias must be 2–40 characters: letters, numbers, hyphens, underscores.");
    if (RESERVED.has(alias)) throw new Error("That alias is reserved.");
    if (db.links[alias]) {
      const err = new Error("Alias already taken."); err.status = 409; throw err;
    }
  } else alias = randomAlias();

  const geoRedirects = normaliseGeoRedirects(body.geoRedirects ?? body.geo);
  if (geoRedirects.length) premiumOnly(user, "Geo redirects");
  if (body.password) premiumOnly(user, "Password-protected links");
  if (body.expiresAt) premiumOnly(user, "Link expiry");
  if (body.clickLimit) premiumOnly(user, "Click limits");
  if (body.title || (body.tags && body.tags.length)) premiumOnly(user, "Titles and tags");

  if (!premium && user) {
    const monthStart = new Date(); monthStart.setDate(1); monthStart.setHours(0, 0, 0, 0);
    const mine = Object.values(db.links)
      .filter((l) => l.ownerId === user.id && l.createdAt >= monthStart.getTime()).length;
    if (mine >= FREE_LINK_LIMIT) {
      const err = new Error(
        `Free plan limit reached (${FREE_LINK_LIMIT} links/month). Upgrade to Premium for unlimited links.`);
      err.status = 402; err.code = "PREMIUM_REQUIRED"; throw err;
    }
  }

  const expiresAt = body.expiresAt ? Date.parse(body.expiresAt) : null;
  if (body.expiresAt && Number.isNaN(expiresAt)) throw new Error("Invalid expiresAt date.");
  const link = {
    alias, url: target, ownerId: user ? user.id : null,
    title: body.title ? String(body.title).slice(0, 120) : null,
    tags: Array.isArray(body.tags) ? body.tags.slice(0, 10).map(String) : [],
    geoRedirects, clicks: 0, events: [], createdAt: now(),
    expiresAt, clickLimit: body.clickLimit ? Number(body.clickLimit) : null,
    passwordHash: body.password ? hashPassword(String(body.password)) : null,
    banned: false,
  };
  db.links[alias] = link;
  persist();
  return link;
}

// ---------- HTTP server ----------
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  const pathname = decodeURIComponent(url.pathname);
  const method = req.method;

  try {
    if (pathname === "/health") return sendJson(res, 200, { ok: true });

    // ----- plans / config -----
    if (pathname === "/api/plans" && method === "GET") {
      return sendJson(res, 200, {
        free: { name: "Free", price: 0, linkLimitPerMonth: FREE_LINK_LIMIT,
          features: ["Shorten links", `${FREE_LINK_LIMIT} links/month`,
            "Basic click count", "Links never expire"] },
        premium: { name: "Premium", prices: PRICES,
          features: ["Unlimited links", "Custom aliases", "Geo redirects",
            "Full analytics: country, city, referrer, UTM, device",
            "QR codes", "Password-protected links", "Link expiry & click limits",
            "Bulk shortening", "API access", "Titles, tags & link editing"] },
        providers: { stripe: !!process.env.STRIPE_SECRET_KEY,
                     paystack: !!process.env.PAYSTACK_SECRET_KEY,
                     google: !!(process.env.GOOGLE_CLIENT_ID &&
                                process.env.GOOGLE_CLIENT_SECRET) },
      });
    }

    // ----- auth -----
    if (pathname === "/api/auth/google" && method === "GET") {
      if (!process.env.GOOGLE_CLIENT_ID || !process.env.GOOGLE_CLIENT_SECRET)
        return fail(res, 400, "Google sign-in is not configured. Set GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET.");
      const state = crypto.randomBytes(16).toString("hex");
      const secure = (req.headers["x-forwarded-proto"] === "https") ? "; Secure" : "";
      res.setHeader("Set-Cookie",
        `sniplink_oauth_state=${state}; HttpOnly; Path=/; SameSite=Lax; Max-Age=600${secure}`);
      const params = new URLSearchParams({
        client_id: process.env.GOOGLE_CLIENT_ID,
        redirect_uri: `${originOf(req)}/api/auth/google/callback`,
        response_type: "code", scope: "openid email profile",
        state, prompt: "select_account" });
      res.writeHead(302, { Location:
        `https://accounts.google.com/o/oauth2/v2/auth?${params}` });
      return res.end();
    }
    if (pathname === "/api/auth/google/callback" && method === "GET") {
      const state = url.searchParams.get("state");
      const cookieState = parseCookies(req).sniplink_oauth_state;
      if (!state || state !== cookieState)
        return fail(res, 400, "Invalid sign-in state. Please try again.");
      const code = url.searchParams.get("code");
      if (!code) return fail(res, 400, "Google sign-in was cancelled.");
      const tokenRes = await fetch("https://oauth2.googleapis.com/token", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ code,
          client_id: process.env.GOOGLE_CLIENT_ID,
          client_secret: process.env.GOOGLE_CLIENT_SECRET,
          redirect_uri: `${originOf(req)}/api/auth/google/callback`,
          grant_type: "authorization_code" }) });
      const tokens = await tokenRes.json();
      if (!tokenRes.ok || !tokens.access_token)
        return fail(res, 401, "Google sign-in failed. Please try again.");
      const profileRes = await fetch(
        "https://www.googleapis.com/oauth2/v3/userinfo",
        { headers: { Authorization: `Bearer ${tokens.access_token}` } });
      const profile = await profileRes.json();
      if (!profileRes.ok || !profile.email || profile.email_verified === false)
        return fail(res, 401, "Google did not return a verified email.");
      let user = findUserByEmail(profile.email);
      if (!user) {
        const email = profile.email.toLowerCase();
        const isAdmin = ADMIN_EMAIL && email === ADMIN_EMAIL;
        user = { id: id(), name: profile.name || email.split("@")[0],
          email, passwordHash: null, googleId: profile.sub,
          role: isAdmin ? "admin" : "user",
          plan: isAdmin ? "premium" : "free", planExpiresAt: null,
          banned: false, apiKeys: [], createdAt: now() };
        db.users[user.id] = user;
      } else if (!user.googleId) user.googleId = profile.sub;
      if (user.banned) return fail(res, 403, "This account has been banned.");
      createSession(req, res, user.id);
      persist();
      res.writeHead(302, { Location:
        `${originOf(req)}/#/${user.role === "admin" ? "admin" : "dashboard"}` });
      return res.end();
    }
    // Manual sign-up requires email verification: start -> code emailed -> verify creates account.
    if ((pathname === "/api/auth/register" || pathname === "/api/auth/register/start") && method === "POST") {
      if (rateLimited("reg:" + clientIp(req), 10, 3600000))
        return fail(res, 429, "Too many sign-ups. Try again later.");
      const body = await readBody(req);
      const email = String(body.email || "").trim().toLowerCase();
      const name = String(body.name || "").trim().slice(0, 80);
      if (!validEmail(email)) return fail(res, 400, "Enter a valid email address.");
      if (!name) return fail(res, 400, "Enter your name.");
      if (String(body.password || "").length < 8)
        return fail(res, 400, "Password must be at least 8 characters.");
      if (findUserByEmail(email))
        return fail(res, 409, "An account with this email already exists. Log in instead.");
      const code = String(crypto.randomInt(0, 1000000)).padStart(6, "0");
      db.pendingSignups[email] = { name, email,
        passwordHash: hashPassword(String(body.password)),
        codeHash: sha256(email + ":" + code), attempts: 0,
        expiresAt: now() + 15 * 60000, createdAt: now() };
      persist();
      const sent = await sendEmail(email, "Your SnipLink verification code",
        `<div style="font-family:system-ui,sans-serif;max-width:480px;margin:auto">` +
        `<h2>Verify your email</h2><p>Hi ${name},</p><p>Your SnipLink verification code is:</p>` +
        `<p style="font-size:34px;font-weight:800;letter-spacing:8px;color:#1b4f72">${code}</p>` +
        `<p>Enter it on the sign-up page to create your account. It expires in 15 minutes.</p>` +
        `<p>If you didn't request this, ignore this email.</p></div>`);
      if (!sent && process.env.ALLOW_DEV_VERIFICATION_CODE !== "1") {
        delete db.pendingSignups[email]; persist();
        return fail(res, 502, "We couldn't send the verification email. Please try again shortly.");
      }
      return sendJson(res, 200, { ok: true, verificationRequired: true, email,
        ...(process.env.ALLOW_DEV_VERIFICATION_CODE === "1" ? { devCode: code } : {}),
        message: "We sent a 6-digit verification code to your email." });
    }
    if (pathname === "/api/auth/register/resend" && method === "POST") {
      if (rateLimited("regresend:" + clientIp(req), 5, 3600000))
        return fail(res, 429, "Too many code requests. Try again later.");
      const body = await readBody(req);
      const email = String(body.email || "").trim().toLowerCase();
      const pending = db.pendingSignups[email];
      if (!pending) return fail(res, 400, "No pending sign-up for this email. Start again.");
      const code = String(crypto.randomInt(0, 1000000)).padStart(6, "0");
      pending.codeHash = sha256(email + ":" + code); pending.attempts = 0;
      pending.expiresAt = now() + 15 * 60000; persist();
      const sent = await sendEmail(email, "Your SnipLink verification code",
        `<div style="font-family:system-ui,sans-serif;max-width:480px;margin:auto">` +
        `<h2>Verify your email</h2><p>Your new SnipLink verification code is:</p>` +
        `<p style="font-size:34px;font-weight:800;letter-spacing:8px;color:#1b4f72">${code}</p>` +
        `<p>It expires in 15 minutes. If you didn't request this, ignore this email.</p></div>`);
      if (!sent) return fail(res, 502, "We couldn't send the verification email. Please try again shortly.");
      return sendJson(res, 200, { ok: true, message: "A new code is on its way." });
    }
    if (pathname === "/api/auth/register/verify" && method === "POST") {
      if (rateLimited("regverify:" + clientIp(req), 20, 3600000))
        return fail(res, 429, "Too many attempts. Try again later.");
      const body = await readBody(req);
      const email = String(body.email || "").trim().toLowerCase();
      const pending = db.pendingSignups[email];
      if (!pending || pending.expiresAt < now())
        return fail(res, 400, "This code has expired. Request a new one.");
      if (pending.attempts >= 5) {
        delete db.pendingSignups[email]; persist();
        return fail(res, 429, "Too many wrong codes. Start sign-up again.");
      }
      if (sha256(email + ":" + String(body.code || "").trim()) !== pending.codeHash) {
        pending.attempts++; persist();
        return fail(res, 400, "Incorrect code. Check your email and try again.");
      }
      if (findUserByEmail(email))
        return fail(res, 409, "An account with this email already exists. Log in instead.");
      const isAdmin = ADMIN_EMAIL && email === ADMIN_EMAIL;
      const user = { id: id(), name: pending.name, email,
        passwordHash: pending.passwordHash, emailVerified: true,
        role: isAdmin ? "admin" : "user",
        plan: isAdmin ? "premium" : "free", planExpiresAt: null,
        banned: false, apiKeys: [], createdAt: now() };
      db.users[user.id] = user;
      delete db.pendingSignups[email];
      createSession(req, res, user.id);
      persist();
      return sendJson(res, 201, { user: publicUser(user) });
    }
    if (pathname === "/api/auth/login" && method === "POST") {
      if (rateLimited("login:" + clientIp(req), 20, 900000))
        return fail(res, 429, "Too many login attempts. Try again later.");
      const body = await readBody(req);
      const user = findUserByEmail(body.email);
      if (!user || !verifyPassword(String(body.password || ""), user.passwordHash))
        return fail(res, 401, "Wrong email or password.");
      if (user.banned) return fail(res, 403, "This account has been banned.");
      createSession(req, res, user.id);
      persist();
      return sendJson(res, 200, { user: publicUser(user) });
    }

    if (pathname === "/api/auth/logout" && method === "POST") {
      const token = parseCookies(req).sniplink_session;
      if (token) delete db.sessions[sha256(token)];
      res.setHeader("Set-Cookie", sessionCookie(req, "", 0));
      persist();
      return sendJson(res, 200, { ok: true });
    }

    if (pathname === "/api/me" && method === "GET") {
      const user = currentUser(req);
      return sendJson(res, 200, { user: publicUser(user) });
    }

    if (pathname === "/api/auth/forgot" && method === "POST") {
      if (rateLimited("forgot:" + clientIp(req), 10, 3600000))
        return fail(res, 429, "Too many requests. Try again later.");
      const body = await readBody(req);
      const user = findUserByEmail(body.email);
      let devResetUrl = null;
      if (user && !user.banned) {
        const token = crypto.randomBytes(32).toString("hex");
        db.resets[sha256(token)] = { userId: user.id, expiresAt: now() + 3600000 };
        persist();
        const resetUrl = `${originOf(req)}/#/reset?token=${token}`;
        const sent = await sendEmail(user.email, "Reset your SnipLink password",
          `<p>Hi ${user.name},</p><p>Reset your password here (valid 1 hour):</p>` +
          `<p><a href="${resetUrl}">${resetUrl}</a></p>` +
          `<p>If you didn't request this, ignore this email.</p>`);
        if (!sent && process.env.ALLOW_DEV_RESET_LINK === "1") devResetUrl = resetUrl;
      }
      // Always succeed — never reveal whether the email exists.
      return sendJson(res, 200, { ok: true,
        message: "If that email has an account, a reset link is on its way.",
        ...(devResetUrl ? { devResetUrl } : {}) });
    }

    if (pathname === "/api/auth/reset" && method === "POST") {
      const body = await readBody(req);
      const record = db.resets[sha256(String(body.token || ""))];
      if (!record || record.expiresAt < now())
        return fail(res, 400, "This reset link is invalid or has expired.");
      if (String(body.password || "").length < 8)
        return fail(res, 400, "Password must be at least 8 characters.");
      const user = db.users[record.userId];
      if (!user) return fail(res, 400, "Account not found.");
      user.passwordHash = hashPassword(String(body.password));
      delete db.resets[sha256(String(body.token))];
      for (const [k, s] of Object.entries(db.sessions))
        if (s.userId === user.id) delete db.sessions[k];
      persist();
      return sendJson(res, 200, { ok: true });
    }

    // ----- guest shorten (landing page, TinyURL-style) -----
    if (pathname === "/api/guest/shorten" && method === "POST") {
      if (rateLimited("guest:" + clientIp(req), 20, 86400000))
        return fail(res, 429, "Guest limit reached. Create a free account for more links.");
      const body = await readBody(req);
      const link = createLink(null, { url: body.url });
      return sendJson(res, 201, { link: publicLink(req, link) });
    }

    // ----- my links -----
    const user = currentUser(req);
    const requireUser = () => {
      if (!user) { fail(res, 401, "Log in first."); return false; }
      if (user.banned) { fail(res, 403, "This account has been banned."); return false; }
      return true;
    };

    if (pathname === "/api/links" && method === "POST") {
      if (!requireUser()) return;
      const body = await readBody(req);
      const link = createLink(user, body);
      return sendJson(res, 201, { link: publicLink(req, link) });
    }
    if (pathname === "/api/bulk" && method === "POST") {
      if (!requireUser()) return;
      premiumOnly(user, "Bulk shortening");
      const body = await readBody(req);
      const urls = Array.isArray(body.urls) ? body.urls.slice(0, 100) : [];
      if (!urls.length) return fail(res, 400, "Send a list of URLs.");
      const created = [], errors = [];
      for (const u of urls) {
        try { created.push(publicLink(req, createLink(user, { url: u }))); }
        catch (e) { errors.push({ url: u, error: e.message }); }
      }
      return sendJson(res, 201, { links: created, errors });
    }
    if (pathname === "/api/my/links" && method === "GET") {
      if (!requireUser()) return;
      const mine = Object.values(db.links)
        .filter((l) => l.ownerId === user.id)
        .sort((a, b) => b.createdAt - a.createdAt)
        .map((l) => publicLink(req, l));
      return sendJson(res, 200, { links: mine, plan: publicUser(user).plan });
    }

    const myLink = pathname.match(/^\/api\/my\/links\/([a-z0-9_-]+)(\/stats)?$/i);
    if (myLink) {
      if (!requireUser()) return;
      const link = db.links[myLink[1].toLowerCase()];
      if (!link || (link.ownerId !== user.id && user.role !== "admin"))
        return fail(res, 404, "Link not found.");
      if (myLink[2] && method === "GET")
        return sendJson(res, 200, summarise(link, isPremium(user)));
      if (method === "DELETE") {
        delete db.links[link.alias]; persist();
        return sendJson(res, 200, { deleted: link.alias });
      }
      if (method === "PATCH") {
        premiumOnly(user, "Link editing");
        const body = await readBody(req);
        if (body.url) link.url = validUrl(body.url);
        if (body.title !== undefined) link.title = body.title ? String(body.title).slice(0, 120) : null;
        if (body.tags !== undefined) link.tags = Array.isArray(body.tags) ? body.tags.slice(0, 10).map(String) : [];
        if (body.geoRedirects !== undefined) link.geoRedirects = normaliseGeoRedirects(body.geoRedirects);
        if (body.expiresAt !== undefined)
          link.expiresAt = body.expiresAt ? Date.parse(body.expiresAt) : null;
        if (body.clickLimit !== undefined)
          link.clickLimit = body.clickLimit ? Number(body.clickLimit) : null;
        if (body.password !== undefined)
          link.passwordHash = body.password ? hashPassword(String(body.password)) : null;
        persist();
        return sendJson(res, 200, { link: publicLink(req, link) });
      }
    }

    // ----- QR codes (premium) -----
    const qrMatch = pathname.match(/^\/api\/qr\/([a-z0-9_-]+)$/i);
    if (qrMatch && method === "GET") {
      if (!requireUser()) return;
      premiumOnly(user, "QR codes");
      const link = db.links[qrMatch[1].toLowerCase()];
      if (!link) return fail(res, 404, "Link not found.");
      const target = `https://api.qrserver.com/v1/create-qr-code/?size=320x320&data=` +
        encodeURIComponent(`${originOf(req)}/${link.alias}`);
      res.writeHead(302, { Location: target });
      return res.end();
    }

    // ----- API keys (premium) -----
    if (pathname === "/api/api-keys" && method === "GET") {
      if (!requireUser()) return;
      return sendJson(res, 200, { keys: (user.apiKeys || [])
        .map((k) => ({ id: k.id, label: k.label, createdAt: k.createdAt })) });
    }
    if (pathname === "/api/api-keys" && method === "POST") {
      if (!requireUser()) return;
      premiumOnly(user, "API access");
      const body = await readBody(req);
      const key = "snip_" + crypto.randomBytes(24).toString("hex");
      user.apiKeys = user.apiKeys || [];
      user.apiKeys.push({ id: id(), label: String(body.label || "API key").slice(0, 60),
        hash: sha256(key), createdAt: now() });
      persist();
      return sendJson(res, 201, { key, note: "Copy it now — it won't be shown again." });
    }
    const keyMatch = pathname.match(/^\/api\/api-keys\/([\w-]+)$/);
    if (keyMatch && method === "DELETE") {
      if (!requireUser()) return;
      user.apiKeys = (user.apiKeys || []).filter((k) => k.id !== keyMatch[1]);
      persist();
      return sendJson(res, 200, { ok: true });
    }

    // ----- checkout -----
    if (pathname === "/api/checkout" && method === "POST") {
      if (!requireUser()) return;
      const body = await readBody(req);
      const plan = body.plan === "yearly" ? "yearly" : "monthly";
      const checkoutUrl = body.provider === "paystack"
        ? await paystackCheckout(req, user, plan)
        : await stripeCheckout(req, user, plan);
      return sendJson(res, 200, { checkoutUrl });
    }
    if (pathname === "/api/checkout/verify" && method === "GET") {
      if (!requireUser()) return;
      const ok = url.searchParams.get("provider") === "paystack"
        ? await paystackVerify(url.searchParams.get("reference") || "")
        : await stripeVerify(url.searchParams.get("session_id") || "");
      return sendJson(res, 200, { paid: ok, user: publicUser(user) });
    }
    if (pathname === "/api/webhooks/stripe" && method === "POST") {
      const raw = await readBody(req, true);
      const secret = process.env.STRIPE_WEBHOOK_SECRET;
      if (secret) {
        const sig = String(req.headers["stripe-signature"] || "");
        const parts = Object.fromEntries(sig.split(",").map((p) => p.split("=")));
        const expected = crypto.createHmac("sha256", secret)
          .update(`${parts.t}.${raw}`).digest("hex");
        if (!parts.v1 || !crypto.timingSafeEqual(
            Buffer.from(expected), Buffer.from(parts.v1)))
          return fail(res, 400, "Bad signature");
      }
      const event = JSON.parse(raw);
      if (event.type === "checkout.session.completed") {
        const s = event.data.object;
        const buyer = db.users[s.metadata?.userId];
        if (buyer && !db.payments.some((p) => p.reference === s.id))
          activatePremium(buyer, s.metadata.plan || "monthly", "stripe", s.id);
      }
      return sendJson(res, 200, { received: true });
    }
    if (pathname === "/api/webhooks/paystack" && method === "POST") {
      const raw = await readBody(req, true);
      const secret = process.env.PAYSTACK_SECRET_KEY;
      if (secret) {
        const expected = crypto.createHmac("sha512", secret).update(raw).digest("hex");
        if (expected !== req.headers["x-paystack-signature"])
          return fail(res, 400, "Bad signature");
      }
      const event = JSON.parse(raw);
      if (event.event === "charge.success") {
        const d = event.data;
        const buyer = db.users[d.metadata?.userId];
        if (buyer && !db.payments.some((p) => p.reference === d.reference))
          activatePremium(buyer, d.metadata.plan || "monthly", "paystack", d.reference);
      }
      return sendJson(res, 200, { received: true });
    }

    // ----- admin -----
    if (pathname.startsWith("/api/admin/")) {
      if (!user || user.role !== "admin") return fail(res, 403, "Admins only.");
      if (pathname === "/api/admin/overview" && method === "GET") {
        const users = Object.values(db.users);
        const links = Object.values(db.links);
        return sendJson(res, 200, {
          users: users.length,
          premiumUsers: users.filter(isPremium).length,
          bannedUsers: users.filter((u) => u.banned).length,
          links: links.length,
          bannedLinks: links.filter((l) => l.banned).length,
          totalClicks: links.reduce((s, l) => s + (l.clicks || 0), 0),
          revenue: db.payments.reduce((s, p) => s + (p.amount || 0), 0),
          payments: db.payments.slice(-20).reverse(),
        });
      }
      if (pathname === "/api/admin/users" && method === "GET") {
        return sendJson(res, 200, { users: Object.values(db.users)
          .sort((a, b) => b.createdAt - a.createdAt)
          .map((u) => ({ ...publicUser(u),
            linkCount: Object.values(db.links).filter((l) => l.ownerId === u.id).length,
            totalClicks: Object.values(db.links)
              .filter((l) => l.ownerId === u.id)
              .reduce((s, l) => s + (l.clicks || 0), 0) })) });
      }
      if (pathname === "/api/admin/links" && method === "GET") {
        return sendJson(res, 200, { links: Object.values(db.links)
          .sort((a, b) => b.createdAt - a.createdAt)
          .map((l) => ({ ...publicLink(req, l),
            ownerEmail: l.ownerId && db.users[l.ownerId]
              ? db.users[l.ownerId].email : "guest" })) });
      }
      const adminUser = pathname.match(/^\/api\/admin\/users\/([\w-]+)\/(ban|unban|grant-premium|revoke-premium)$/);
      if (adminUser && method === "POST") {
        const target = db.users[adminUser[1]];
        if (!target) return fail(res, 404, "User not found.");
        if (target.role === "admin" && adminUser[2] === "ban")
          return fail(res, 400, "You can't ban an admin.");
        if (adminUser[2] === "ban") {
          target.banned = true;
          for (const [k, s] of Object.entries(db.sessions))
            if (s.userId === target.id) delete db.sessions[k];
        }
        if (adminUser[2] === "unban") target.banned = false;
        if (adminUser[2] === "grant-premium") {
          target.plan = "premium";
          target.planExpiresAt = Math.max(now(), target.planExpiresAt || 0) + 30 * 86400000;
        }
        if (adminUser[2] === "revoke-premium") {
          target.plan = "free"; target.planExpiresAt = null;
        }
        persist();
        return sendJson(res, 200, { user: publicUser(target) });
      }
      const adminLink = pathname.match(/^\/api\/admin\/links\/([a-z0-9_-]+)\/(ban|unban)$/i);
      if (adminLink && method === "POST") {
        const link = db.links[adminLink[1].toLowerCase()];
        if (!link) return fail(res, 404, "Link not found.");
        link.banned = adminLink[2] === "ban";
        persist();
        return sendJson(res, 200, { link: publicLink(req, link) });
      }
      const adminDeleteLink = pathname.match(/^\/api\/admin\/links\/([a-z0-9_-]+)$/i);
      if (adminDeleteLink && method === "DELETE") {
        const alias = adminDeleteLink[1].toLowerCase();
        if (!db.links[alias]) return fail(res, 404, "Link not found.");
        delete db.links[alias]; persist();
        return sendJson(res, 200, { deleted: alias });
      }
      if (adminDeleteLink && method === "GET") {
        const link = db.links[adminDeleteLink[1].toLowerCase()];
        if (!link) return fail(res, 404, "Link not found.");
        const owner = link.ownerId ? db.users[link.ownerId] : null;
        return sendJson(res, 200, {
          link: { ...publicLink(req, link),
            ownerEmail: owner ? owner.email : "guest",
            ownerName: owner ? owner.name : null,
            geoRedirects: link.geoRedirects || [] },
          stats: summarise(link, true),
        });
      }
      if (adminDeleteLink && method === "PATCH") {
        const alias = adminDeleteLink[1].toLowerCase();
        const link = db.links[alias];
        if (!link) return fail(res, 404, "Link not found.");
        const body = await readBody(req);
        if (body.url) link.url = validUrl(body.url);
        if (body.title !== undefined) link.title = body.title ? String(body.title).slice(0, 120) : null;
        if (body.tags !== undefined) link.tags = Array.isArray(body.tags) ? body.tags.slice(0, 10).map(String) : [];
        if (body.geoRedirects !== undefined) link.geoRedirects = normaliseGeoRedirects(body.geoRedirects);
        if (body.expiresAt !== undefined)
          link.expiresAt = body.expiresAt ? Date.parse(body.expiresAt) : null;
        if (body.clickLimit !== undefined)
          link.clickLimit = body.clickLimit ? Number(body.clickLimit) : null;
        if (body.password !== undefined)
          link.passwordHash = body.password ? hashPassword(String(body.password)) : null;
        if (body.banned !== undefined) link.banned = !!body.banned;
        if (body.newAlias) {
          const next = String(body.newAlias).trim().toLowerCase();
          if (!/^[a-z0-9][a-z0-9_-]{1,39}$/.test(next))
            return fail(res, 400, "Alias must be 2-40 letters, numbers, - or _.");
          if (RESERVED.has(next)) return fail(res, 400, "That alias is reserved.");
          if (next !== alias && db.links[next]) return fail(res, 409, "That alias is already taken.");
          if (next !== alias) {
            delete db.links[alias];
            link.alias = next;
            db.links[next] = link;
          }
        }
        persist();
        return sendJson(res, 200, { link: publicLink(req, link) });
      }
      return fail(res, 404, "Unknown admin endpoint.");
    }

    // ----- legacy API (v1 compatibility) -----
    if (pathname === "/api/shorten" && method === "POST") {
      if (!requireUser()) return;
      const body = await readBody(req);
      const link = createLink(user, body);
      return sendJson(res, 201, { alias: link.alias, url: link.url,
        geoRedirects: link.geoRedirects,
        shortUrl: `${originOf(req)}/${link.alias}` });
    }
    const legacyStats = pathname.match(/^\/api\/stats\/([a-z0-9_-]+)$/i);
    if (legacyStats && method === "GET") {
      if (!requireUser()) return;
      const link = db.links[legacyStats[1].toLowerCase()];
      if (!link || (link.ownerId !== user.id && user.role !== "admin"))
        return fail(res, 404, "Link not found.");
      return sendJson(res, 200, summarise(link, isPremium(user)));
    }

    // ----- blog (blog.sniplink.xyz and /blog) -----
    if (method === "GET" || method === "HEAD") {
      const host = String(req.headers.host || "").toLowerCase();
      const isBlogHost = host.startsWith("blog.");
      let blogPath = null;
      if (isBlogHost) blogPath = pathname === "/" ? "index" : pathname.slice(1);
      else if (pathname === "/blog" || pathname === "/blog/") blogPath = "index";
      else if (pathname.startsWith("/blog/")) blogPath = pathname.slice(6);
      if (blogPath !== null) {
        let file = null;
        if (blogPath === "index") file = "blog/index.html";
        else if (/^(blog\/)?img\/[a-z0-9-]+\.png$/.test(blogPath)) file = "blog/img/" + blogPath.split("/").pop();
        else if (blogPath === "sitemap.xml" || blogPath === "robots.txt") file = "blog/" + blogPath;
        else if (/^[a-z0-9-]+$/.test(blogPath)) file = "blog/" + blogPath + ".html";
        if (file && fs.existsSync(path.join(ROOT, file))) {
          const ext = path.extname(file);
          res.writeHead(200, { "Content-Type": MIME[ext] || (ext === ".xml" ? "application/xml" : "text/plain"),
            "X-Content-Type-Options": "nosniff" });
          return res.end(method === "HEAD" ? undefined : fs.readFileSync(path.join(ROOT, file)));
        }
        // fall through to static files (styles.css, logo, icons) on blog host too
      }
    }

    // ----- static files -----
    const staticFiles = { "/": "index.html", "/index.html": "index.html",
      "/styles.css": "styles.css", "/app.js": "app.js", "/links.json": "links.json",
      "/privacy": "privacy.html", "/privacy.html": "privacy.html",
      "/terms": "terms.html", "/terms.html": "terms.html",
      "/logo.svg": "logo.svg", "/logo.png": "logo.png",
      "/favicon-32.png": "favicon-32.png", "/favicon.ico": "favicon-32.png",
      "/apple-touch-icon.png": "apple-touch-icon.png",
      "/icon-192.png": "icon-192.png", "/og-image.png": "og-image.png",
      "/site.webmanifest": "site.webmanifest", "/consent.js": "consent.js",
      "/robots.txt": "robots.txt", "/sitemap.xml": "sitemap.xml",
      "/a58e9df040a2e45658b81b6b02269237.txt": "a58e9df040a2e45658b81b6b02269237.txt" };
    if (staticFiles[pathname] && (method === "GET" || method === "HEAD")) {
      const file = path.join(ROOT, staticFiles[pathname]);
      res.writeHead(200, { "Content-Type": MIME[path.extname(file)] || "text/plain",
        "X-Content-Type-Options": "nosniff" });
      return res.end(method === "HEAD" ? undefined : fs.readFileSync(file));
    }

    // ----- short-link redirect -----
    const alias = pathname.slice(1).toLowerCase();
    const link = db.links[alias];
    if (link && /^[a-z0-9][a-z0-9_-]*$/.test(alias) && method === "GET") {
      const owner = link.ownerId ? db.users[link.ownerId] : null;
      if (link.banned || (owner && owner.banned))
        return sendJson(res, 403, { error: "This link has been disabled." });
      if (link.expiresAt && now() > link.expiresAt)
        return sendJson(res, 410, { error: "This link has expired." });
      if (link.clickLimit && (link.clicks || 0) >= link.clickLimit)
        return sendJson(res, 410, { error: "This link has reached its click limit." });
      if (link.passwordHash) {
        res.writeHead(200, { "Content-Type": MIME[".html"] });
        return res.end(passwordPage(alias));
      }
      const geo = await getGeo(req);
      const destination = resolveDestination(link, geo);
      recordClick(req, url, link, geo, destination);
      persist();
      res.writeHead(302, { Location: destination.url, "Cache-Control": "no-store" });
      return res.end();
    }
    const unlock = pathname.match(/^\/([a-z0-9_-]+)\/unlock$/i);
    if (unlock && method === "POST") {
      const target = db.links[unlock[1].toLowerCase()];
      if (!target || !target.passwordHash) return fail(res, 404, "Link not found.");
      const body = await readBody(req);
      if (!verifyPassword(String(body.password || ""), target.passwordHash))
        return fail(res, 401, "Wrong password.");
      const geo = await getGeo(req);
      const destination = resolveDestination(target, geo);
      recordClick(req, url, target, geo, destination);
      persist();
      return sendJson(res, 200, { url: destination.url });
    }

    res.writeHead(404, { "Content-Type": MIME[".html"] });
    return res.end(fs.readFileSync(path.join(ROOT, "404.html")));
  } catch (err) {
    return fail(res, err.status || 400,
      err.code === "PREMIUM_REQUIRED" ? err.message : (err.message || "Bad request"));
  }
});

function passwordPage(alias) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Password required — SnipLink</title>
<style>body{font-family:system-ui,sans-serif;background:#dff2fa;color:#17303f;
display:grid;place-items:center;min-height:100vh;margin:0}
.card{background:#fff;padding:32px;border-radius:18px;max-width:360px;width:90%;
box-shadow:0 12px 32px rgba(27,79,114,.12)}input{width:100%;padding:12px;
border:1.5px solid #dce8ee;border-radius:10px;box-sizing:border-box}
button{width:100%;padding:13px;margin-top:14px;background:#1b4f72;color:#fff;
border:0;border-radius:10px;font-weight:700;cursor:pointer}
.err{color:#b3261e}</style></head><body><div class="card">
<h2>🔒 Password required</h2><p>This link is password-protected.</p>
<form id="f"><input type="password" id="p" placeholder="Password" required>
<button>Continue</button><p class="err" id="e"></p></form></div>
<script>document.getElementById('f').addEventListener('submit',async(ev)=>{
ev.preventDefault();
const r=await fetch('/${alias}/unlock',{method:'POST',
headers:{'Content-Type':'application/json'},
body:JSON.stringify({password:document.getElementById('p').value})});
const d=await r.json();
if(r.ok)location.replace(d.url);
else document.getElementById('e').textContent=d.error||'Wrong password.';});
</script></body></html>`;
}

if (require.main === module) {
  server.listen(PORT, () =>
    console.log(`SnipLink running on http://localhost:${PORT}`));
}
module.exports = server;
