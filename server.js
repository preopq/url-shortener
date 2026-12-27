"use strict";
/**
 * SnipLink — sellable URL shortener SaaS. Zero dependencies, Node 18+.
 *
 * Accounts (register / login / forgot password), Free/Pro/Business/Enterprise plans,
 * Stripe + Paystack checkout, per-link analytics, geo redirects, QR codes,
 * password-protected links, expiry, click limits, bulk shortening, API keys,
 * and an admin panel (ban users / ban links / grant premium).
 *
 * Run: npm start   (PORT env var, default 3000)
 * Data: data/links-db.json (created automatically). For serious scale swap
 * the JSON store for Postgres — every read/write goes through load()/persist().
 *
 * Key environment variables (see README for the full list):
 *   ADMIN_EMAIL            this email becomes admin (Business plan) on sign-up
 *   STRIPE_SECRET_KEY      enables Stripe checkout (USD)
 *   STRIPE_WEBHOOK_SECRET  verifies Stripe webhooks
 *   PAYSTACK_SECRET_KEY    legacy/dormant (checkout is USD via Stripe)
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
  pro: { monthly: { usd: 7, days: 30 }, yearly: { usd: 70, days: 365 } },
  business: { monthly: { usd: 19, days: 30 }, yearly: { usd: 190, days: 365 } },
};
const FREE_LINK_LIMIT = Number(process.env.FREE_LINK_LIMIT) || 25; // per month
const PRO_LINK_LIMIT = Number(process.env.PRO_LINK_LIMIT) || 500; // per month

const RESERVED = new Set(["index", "404", "links", "app", "styles", "api",
  "admin", "health", "login", "signup", "pricing", "dashboard", "create", "tools", "settings", "favicon.ico",
  "privacy", "terms", "blog", "features", "forgot", "reset", "refund",
  "report-abuse", "bio", "checkout-success"]);
const SPA_PATHS = new Set(["/", "/pricing", "/features", "/login", "/signup",
  "/forgot", "/reset", "/dashboard", "/create", "/tools", "/settings", "/admin", "/checkout-success"]);
const EVENT_RETENTION_MS = 365 * 86400000;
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
db.abuseReports = db.abuseReports || [];
db.customDomains = db.customDomains || {};
db.twoFactorChallenges = db.twoFactorChallenges || {};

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

// ---------- destination safety ----------
const SHORTENER_HOSTS = new Set(["bit.ly","tinyurl.com","t.co","goo.gl","ow.ly",
  "is.gd","buff.ly","rebrand.ly","cutt.ly","shorturl.at","rb.gy","s.id",
  "bl.ink","short.io","v.gd","tiny.cc","qr.ae","lnkd.in","sniplink.xyz",
  "www.sniplink.xyz","blog.sniplink.xyz"]);
function isPrivateHost(host) {
  const h = String(host || "").toLowerCase().replace(/^\[|\]$/g, "");
  if (h === "localhost" || h.endsWith(".localhost") || h.endsWith(".local") ||
      h.endsWith(".internal") || h.endsWith(".lan") || h.endsWith(".home")) return true;
  if (h.includes(":")) // IPv6 literal: only allow clearly public (starts 2/3)
    return !/^[23]/.test(h);
  const m = h.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!m) return false;
  const [a, b] = [Number(m[1]), Number(m[2])];
  return a === 0 || a === 10 || a === 127 || a >= 224 ||
    (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) ||
    (a === 169 && b === 254) || (a === 100 && b >= 64 && b <= 127) ||
    (a === 198 && (b === 18 || b === 19));
}
function assertSafeDestination(urlObj) {
  const host = urlObj.hostname.toLowerCase();
  if (urlObj.username || urlObj.password)
    throw new Error("URLs with embedded credentials are not allowed.");
  if (isPrivateHost(host))
    throw new Error("That destination points to a private or local address and cannot be shortened.");
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host.includes(":"))
    throw new Error("IP-address destinations cannot be shortened. Use a domain name.");
  if (SHORTENER_HOSTS.has(host))
    throw new Error("Links to other URL shorteners (or to SnipLink itself) are not allowed.");
  if (/(^|\.)(example|test|invalid|localhost)$/.test(host) && host !== "example.com" && !host.endsWith(".example.com"))
    throw new Error("That destination domain cannot be shortened.");
  if (/login|verify|secure|account|wallet|banking/.test(host) &&
      /(free|bonus|claim|prize|gift|airdrop)/.test(host))
    throw new Error("That destination looks like a phishing pattern and was blocked.");
}
// Async blocklist checks. Fail-open on network errors (documented in README):
// local rules above always apply; external lists are best-effort with timeout.
async function checkDestinationSafety(env, rawUrl) {
  const url = new URL(rawUrl);
  assertSafeDestination(url);
  if (env && env.DISABLE_EXTERNAL_SAFETY_CHECKS === "1") return;
  const key = env && env.SAFE_BROWSING_API_KEY;
  try {
    if (key) {
      const res = await fetch(
        `https://safebrowsing.googleapis.com/v4/threatMatches:find?key=${encodeURIComponent(key)}`,
        { method: "POST", headers: { "Content-Type": "application/json" },
          signal: AbortSignal.timeout(2500),
          body: JSON.stringify({ client: { clientId: "sniplink", clientVersion: "1.0" },
            threatInfo: { threatTypes: ["MALWARE", "SOCIAL_ENGINEERING",
              "UNWANTED_SOFTWARE", "POTENTIALLY_HARMFUL_APPLICATION"],
              platformTypes: ["ANY_PLATFORM"], threatEntryTypes: ["URL"],
              threatEntries: [{ url: rawUrl }] } }) });
      if (res.ok) {
        const data = await res.json().catch(() => ({}));
        if (data.matches && data.matches.length) {
          const err = new Error("That destination is flagged as malware or phishing by Google Safe Browsing and was blocked.");
          err.status = 422; throw err;
        }
      }
    }
    // URLhaus (abuse.ch) host check — free, no key.
    const form = new URLSearchParams({ host: url.hostname });
    const res = await fetch("https://urlhaus-api.abuse.ch/v1/host/", {
      method: "POST", body: form, signal: AbortSignal.timeout(2500) });
    if (res.ok) {
      const data = await res.json().catch(() => ({}));
      if (data.query_status === "is_host" && Number(data.url_count) > 0 &&
          (data.blacklists && (data.blacklists.spamhaus_dbl === "listed" ||
           data.blacklists.surbl === "listed"))) {
        const err = new Error("That destination host is on a malware blocklist (URLhaus) and was blocked.");
        err.status = 422; throw err;
      }
    }
  } catch (e) {
    if (e && e.status === 422) throw e;
    // fail open: external list unreachable — local rules already applied
  }
}
function normaliseDeviceRedirects(input) {
  if (input == null) return {};
  if (typeof input !== "object" || Array.isArray(input))
    throw new Error("deviceRedirects must be an object.");
  const out = {};
  for (const k of ["android", "ios", "desktop"])
    if (input[k]) out[k] = validUrl(input[k]);
  return out;
}
function deviceKind(ua) {
  const s = String(ua || "");
  if (/android/i.test(s)) return "android";
  if (/iphone|ipad|ipod/i.test(s)) return "ios";
  return "desktop";
}
function isInAppBrowser(ua) {
  return /FBAN|FBAV|FB_IAB|Instagram|musical_ly|BytedanceWebview|TikTok|Twitter|LinkedInApp|Snapchat|Pinterest|Line\/|MicroMessenger|WhatsApp/i
    .test(String(ua || ""));
}
function escapeHtml(s) {
  return String(s ?? "").replace(/[&<>"']/g,
    (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

function validUrl(raw) {
  let value = String(raw || "").trim();
  if (!/^[a-z][a-z0-9+.-]*:/i.test(value)) value = "https://" + value;
  const url = new URL(value);
  if (!["http:", "https:"].includes(url.protocol))
    throw new Error("Only http/https URLs are allowed.");
  if (!url.hostname.includes(".")) throw new Error("Enter a complete web address.");
  assertSafeDestination(url);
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
  return `sniplink_session=${token}; HttpOnly; Path=/; SameSite=Lax; Max-Age=${Math.max(0, Math.floor(maxAgeDays * 86400))}${secure}`;
}
function createSession(req, res, userId) {
  const token = crypto.randomBytes(32).toString("hex");
  db.sessions[sha256(token)] = { userId, createdAt: now(),
    expiresAt: now() + SESSION_DAYS * 86400000 };
  res.setHeader("Set-Cookie", sessionCookie(req, token, SESSION_DAYS));
  return token;
}
function lookupSession(token) {
  if (!/^[a-f0-9]{64}$/i.test(String(token || ""))) return null;
  const session = db.sessions[sha256(token)];
  if (!session || session.expiresAt < now()) return null;
  const user = db.users[session.userId];
  return user ? { user, expiresAt: session.expiresAt } : null;
}
// Bearer-token fallback: iOS Safari may drop the session cookie, so the
// app also stores the session token and sends it as Authorization: Bearer.
// Same 64-hex token, hashed at rest; cookie auth keeps working as before.
function bearerToken(req) {
  const m = /^Bearer\s+(.+)$/i.exec(req.headers.authorization || "");
  return m ? m[1].trim() : "";
}
function sessionTokens(req) {
  return [...new Set([bearerToken(req),
    parseCookies(req).sniplink_session || ""].filter(Boolean))];
}
function currentUser(req) {
  // API key (premium), bearer session token, or session cookie
  const apiKey = req.headers["x-api-key"];
  if (apiKey) {
    const keyHash = sha256(String(apiKey));
    for (const user of Object.values(db.users)) {
      if ((user.apiKeys || []).some((k) => k.hash === keyHash)) return user;
    }
    return null;
  }
  for (const token of sessionTokens(req)) {
    const found = lookupSession(token);
    if (found) return found.user;
  }
  return null;
}

// ---------- plans: free < pro < business < enterprise ----------
const PLAN_RANK = { free: 0, pro: 1, business: 2, enterprise: 3 };
const PLAN_NAMES = { free: "Free", pro: "Pro", business: "Business",
  enterprise: "Enterprise" };
function normalizedPlan(user) {
  if (!user) return "free";
  const active = !user.planExpiresAt || user.planExpiresAt > now();
  let plan = String(user.plan || "free").toLowerCase();
  if (plan === "premium") plan = "business"; // grandfathered legacy Premium
  if (!(plan in PLAN_RANK)) plan = "free";
  if (plan !== "free" && !active) plan = "free";
  if (user.role === "admin" && PLAN_RANK[plan] < PLAN_RANK.business)
    plan = "business";
  return plan;
}
const planRank = (user) =>
  PLAN_RANK[typeof user === "string" ? user : normalizedPlan(user)] ?? 0;
const hasPlan = (user, required) => planRank(user) >= PLAN_RANK[required];
// Back-compat: "premium" now means any paid plan (Pro or above).
const isPremium = (user) => planRank(user) >= PLAN_RANK.pro;
function requirePlan(user, requiredPlan, feature) {
  if (!hasPlan(user, requiredPlan)) {
    const name = PLAN_NAMES[requiredPlan] || requiredPlan;
    const err = new Error(
      `${feature} is a ${name} feature. Upgrade to ${name} to use it.`);
    err.status = 402; err.code = "PLAN_REQUIRED";
    err.requiredPlan = requiredPlan;
    throw err;
  }
}
const premiumOnly = (user, feature, requiredPlan = "pro") =>
  requirePlan(user, requiredPlan, feature);
function parseDateValue(value, field) {
  if (value === null || value === undefined || value === "") return null;
  const ms = typeof value === "number" ? value
    : /^\d+$/.test(String(value).trim()) ? Number(value)
    : Date.parse(value);
  if (!Number.isFinite(ms) || ms <= 0)
    throw new Error(`Invalid ${field} date.`);
  return ms;
}
const csvEscape = (v) => {
  const s = v === null || v === undefined ? "" : String(v);
  return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
};
const toCsv = (rows) =>
  rows.map((r) => r.map(csvEscape).join(",")).join("\r\n") + "\r\n";
function publicUser(user) {
  if (!user) return null;
  return { id: user.id, name: user.name, email: user.email, role: user.role,
    plan: normalizedPlan(user),
    planExpiresAt: user.planExpiresAt || null,
    banned: !!user.banned, createdAt: user.createdAt,
    username: user.username || null, bioTitle: user.bioTitle || null,
    bioText: user.bioText || null, bioLinks: user.bioLinks || [],
    teamOf: user.teamOf || null,
    twoFactorEnabled: !!user.totpEnabled,
    hasPassword: !!user.passwordHash,
    lastLogin: user.lastLogin || null,
    workspaceOwnerId: (user.teamOf && user.teamOf.ownerId) || user.id };
}
function findUserByEmail(email) {
  const e = String(email || "").trim().toLowerCase();
  return Object.values(db.users).find((u) => u.email === e) || null;
}


// ---------- teams / workspaces ----------
function workspaceOwner(user) {
  if (!user || !user.teamOf || !user.teamOf.ownerId ||
      user.teamOf.ownerId === user.id) return null;
  return db.users[user.teamOf.ownerId] || null;
}
function claimTeamInvites(user) {
  if (!user) return user;
  const matches = [];
  for (const owner of Object.values(db.users)) {
    if (owner.id === user.id) continue;
    for (const m of owner.teamMembers || [])
      if (m.email === user.email) matches.push({ owner, member: m });
  }
  if (!matches.length) return user;
  matches.sort((a, b) => (b.member.invitedAt || 0) - (a.member.invitedAt || 0));
  const { owner, member } = matches[0];
  let dirty = false;
  if (member.status !== "active" || member.userId !== user.id) {
    member.status = "active"; member.userId = user.id; dirty = true;
  }
  if (!user.teamOf || user.teamOf.ownerId !== owner.id ||
      user.teamOf.role !== member.role) {
    user.teamOf = { ownerId: owner.id, role: member.role }; dirty = true;
  }
  if (dirty) persist();
  return user;
}
function linkAccess(user, link) {
  const owner = link && link.ownerId ? db.users[link.ownerId] || null : null;
  const isOwner = !!user && !!link && link.ownerId === user.id;
  let role = null;
  if (user && link && user.teamOf && user.teamOf.ownerId === link.ownerId)
    role = user.teamOf.role || "member";
  if (!role && user && owner)
    for (const m of owner.teamMembers || [])
      if (m.status === "active" &&
          (m.userId === user.id || m.email === user.email)) role = m.role;
  const isTeam = !!role && !isOwner;
  const isAdmin = !!user && user.role === "admin";
  const canView = isOwner || isTeam || isAdmin;
  const canManage = isAdmin || isOwner ||
    (isTeam && !(normalizedPlan(owner) === "enterprise" && role === "member"));
  return { owner, isOwner, isTeam, role, isAdmin, canView, canManage };
}
const gateUserFor = (user, owner) =>
  planRank(owner) > planRank(user) ? owner : user;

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
function resolveDestination(link, geo, ua) {
  const kind = deviceKind(ua);
  const dev = (link.deviceRedirects || {})[kind];
  if (dev) return { url: dev, matchedRule: `device:${kind}`, variant: null };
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
  if (best) return { url: best.rule.url, matchedRule: ruleLabel(best.rule), variant: null };
  if (link.abVariantUrl) {
    const weight = Math.min(100, Math.max(0, Number(link.abWeight ?? 50)));
    const toB = (crypto.randomInt(0, 100)) < weight;
    return toB ? { url: link.abVariantUrl, matchedRule: "A/B:B", variant: "B" }
               : { url: link.url, matchedRule: "A/B:A", variant: "A" };
  }
  return { url: link.url, matchedRule: "Default", variant: null };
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

// ---------- aggregate click counters ----------
// Breakdowns must not cap at MAX_EVENTS: every click increments per-link
// aggregate counters (link.agg) that live independently of the capped
// recent-events list. Events are kept only for the recent-clicks table/CSV.
// Links created before aggregates existed are backfilled from their stored
// events; clicks older than the stored events cannot be attributed honestly,
// so they are kept as agg.base and shown in every breakdown under
// EARLIER_LABEL, making each breakdown sum exactly to total clicks.
const EARLIER_LABEL = "Earlier clicks (before detailed tracking)";
const MAX_AGG_VISITORS = 50000; // hashed visitor ids kept per link
const AGG_FIELDS = [
  ["byCountry", "country"], ["byRegion", "region"], ["byCity", "city"],
  ["byContinent", "continent"], ["byReferrer", "referrerHost"],
  ["byUtmSource", "utmSource"], ["byUtmMedium", "utmMedium"],
  ["byUtmCampaign", "utmCampaign"], ["byDestination", "destination"],
  ["byMatchedRule", "matchedRule"], ["byVariant", "variant"],
  ["byDevice", "device"], ["byBrowser", "browser"], ["byOs", "os"],
];
function emptyAgg() {
  const agg = { v: 1, total: 0, base: 0, byDay: {}, byHour: {},
    visitors: {}, visitorCount: 0, visitorsTruncated: false };
  for (const [name] of AGG_FIELDS) agg[name] = {};
  return agg;
}
function aggInc(map, key) {
  const k = String(key || "Unknown");
  const next = (Object.prototype.hasOwnProperty.call(map, k) ? map[k] : 0) + 1;
  // defineProperty so keys like "__proto__" become plain own properties.
  Object.defineProperty(map, k,
    { value: next, enumerable: true, writable: true, configurable: true });
}
function aggAdd(agg, e) {
  agg.total++;
  for (const [name, field] of AGG_FIELDS) aggInc(agg[name], e[field]);
  const t = new Date(e.at).getTime();
  if (Number.isFinite(t)) {
    aggInc(agg.byDay, String(e.at).slice(0, 10));
    const hour = Math.floor(t / 3600000) * 3600000;
    if (!Object.prototype.hasOwnProperty.call(agg.byHour, hour)) {
      // Hourly buckets only feed the 24h/7d windows: keep the last 8 days.
      const cutoff = hour - 8 * 86400000;
      for (const k of Object.keys(agg.byHour))
        if (Number(k) < cutoff) delete agg.byHour[k];
    }
    aggInc(agg.byHour, hour);
  }
  if (e.visitor && !Object.prototype.hasOwnProperty.call(agg.visitors, e.visitor)) {
    if (agg.visitorCount < MAX_AGG_VISITORS) {
      Object.defineProperty(agg.visitors, e.visitor,
        { value: 1, enumerable: true, writable: true, configurable: true });
      agg.visitorCount++;
    } else agg.visitorsTruncated = true;
  }
}
function ensureAgg(link) {
  if (link.agg && link.agg.v === 1 && link.agg.byDay && link.agg.byHour) {
    for (const [name] of AGG_FIELDS) link.agg[name] = link.agg[name] || {};
    link.agg.visitors = link.agg.visitors || {};
    if (typeof link.agg.visitorCount !== "number")
      link.agg.visitorCount = Object.keys(link.agg.visitors).length;
    // Self-heal: clicks recorded without aggregates (e.g. by older code
    // during a rollout) fold into the unattributed earlier bucket.
    const gap = (link.clicks || 0) - (link.agg.total + link.agg.base);
    if (gap > 0) link.agg.base += gap;
    return link.agg;
  }
  const agg = emptyAgg();
  const events = link.events || [];
  for (const e of events) aggAdd(agg, e);
  // Clicks with no stored event (capped/pruned before aggregates existed).
  agg.base = Math.max(0, (link.clicks || 0) - events.length);
  link.agg = agg;
  return agg;
}

function recordClick(req, url, link, geo, destination) {
  link.lastClickAt = now();
  const referrer = String(req.headers.referer || req.headers.referrer || "").slice(0, 500);
  let referrerHost = "Direct";
  try { if (referrer) referrerHost = new URL(referrer).hostname; } catch { /* Direct */ }
  const ip = clientIp(req);
  link.events = link.events || [];
  const event = {
    at: new Date().toISOString(),
    country: geo.country || "Unknown", region: geo.region || null,
    city: geo.city || null, continent: geo.continent || null,
    latitude: geo.latitude ?? null, longitude: geo.longitude ?? null,
    destination: destination.url, matchedRule: destination.matchedRule,
    variant: destination.variant || null,
    referrer: referrer || null, referrerHost,
    utmSource: url.searchParams.get("utm_source"),
    utmMedium: url.searchParams.get("utm_medium"),
    utmCampaign: url.searchParams.get("utm_campaign"),
    ...parseUserAgent(req.headers["user-agent"]),
    language: String(req.headers["accept-language"] || "").split(",")[0] || null,
    visitor: ip ? sha256(IP_SALT + ip).slice(0, 16) : null,
  };
  ensureAgg(link); // backfill from stored events before counting this click
  link.clicks = (link.clicks || 0) + 1;
  aggAdd(link.agg, event);
  link.events.push(event);
  const cutoff = now() - EVENT_RETENTION_MS;
  link.events = link.events.filter((e) => new Date(e.at).getTime() >= cutoff);
  if (link.events.length > MAX_EVENTS)
    link.events.splice(0, link.events.length - MAX_EVENTS);
}
function summarise(link, full) {
  const events = link.events || [];
  const agg = ensureAgg(link);
  const totalClicks = Math.max(link.clicks || 0, agg.total + agg.base);
  const base = { alias: link.alias, url: link.url, title: link.title || null,
    clicks: totalClicks, createdAt: link.createdAt || null,
    lastClickAt: link.lastClickAt || null };
  if (!full) return { ...base, premiumRequiredFor: "detailed analytics",
    planRequiredFor: "detailed analytics", requiredPlan: "pro" };
  const rows = (map) => {
    const counts = { ...(map || {}) };
    if (agg.base > 0) counts[EARLIER_LABEL] = (counts[EARLIER_LABEL] || 0) + agg.base;
    return Object.entries(counts).map(([value, clicks]) => ({ value, clicks }))
      .sort((a, b) => b.clicks - a.clicks);
  };
  const nowMs = Date.now();
  const hourMs = 3600000;
  const startHour = Math.floor(nowMs / hourMs) * hourMs - 23 * hourMs;
  const hourly = Array.from({ length: 24 }, (_, i) => {
    const t = startHour + i * hourMs;
    return { t, clicks: agg.byHour[t] || 0 };
  });
  // Window counts from hourly buckets (hour granularity). Earlier clicks
  // (agg.base) have no timestamps: they only count towards a window when
  // the link itself is younger than that window (then every click is
  // necessarily inside it); otherwise the window count is a minimum when
  // the oldest stored event is still inside the window.
  const createdMs = Number(link.createdAt) || null;
  const oldestEventMs = events.length
    ? new Date(events[0].at).getTime() : null;
  const windowCount = (windowMs) => {
    const from = Math.floor((nowMs - windowMs) / hourMs) * hourMs;
    let n = 0;
    for (const [k, v] of Object.entries(agg.byHour))
      if (Number(k) >= from) n += v;
    let isMinimum = false;
    if (agg.base > 0) {
      if (createdMs && createdMs >= nowMs - windowMs) n = totalClicks;
      else if (!oldestEventMs || oldestEventMs >= nowMs - windowMs)
        isMinimum = true;
    }
    return { n: Math.min(n, totalClicks), isMinimum };
  };
  const last24h = windowCount(24 * hourMs);
  const last7d = windowCount(7 * 24 * hourMs);
  return { ...base,
    uniqueVisitors: agg.visitorCount,
    uniqueVisitorsIsMinimum: agg.base > 0 || !!agg.visitorsTruncated,
    earlierClicks: agg.base,
    geoRedirects: link.geoRedirects || [],
    byCountry: rows(agg.byCountry), byRegion: rows(agg.byRegion),
    byCity: rows(agg.byCity), byReferrer: rows(agg.byReferrer),
    byUtmSource: rows(agg.byUtmSource), byUtmMedium: rows(agg.byUtmMedium),
    byUtmCampaign: rows(agg.byUtmCampaign),
    byDestination: rows(agg.byDestination),
    byMatchedRule: rows(agg.byMatchedRule),
    byVariant: rows(agg.byVariant), deviceRedirects: link.deviceRedirects || {},
    abVariantUrl: link.abVariantUrl || null, abWeight: link.abWeight ?? null,
    health: link.health || null,
    byDevice: rows(agg.byDevice), byBrowser: rows(agg.byBrowser),
    byOs: rows(agg.byOs),
    clicksByDay: Object.entries(agg.byDay)
      .map(([day, clicks]) => ({ day, clicks }))
      .sort((a, b) => a.day.localeCompare(b.day)),
    hourly, clicksLast24h: last24h.n, clicksLast7d: last7d.n,
    clicksLast24hIsMinimum: last24h.isMinimum,
    clicksLast7dIsMinimum: last7d.isMinimum,
    byContinent: rows(agg.byContinent),
    recentClicks: events.slice(-50).reverse(),
  };
}
function publicLink(req, link) {
  const origin = link.customDomain ? `https://${link.customDomain}` : originOf(req);
  return { alias: link.alias, url: link.url, title: link.title || null,
    tags: link.tags || [], shortUrl: `${origin}/${link.alias}`,
    customDomain: link.customDomain || null,
    deviceRedirects: link.deviceRedirects || {},
    abVariantUrl: link.abVariantUrl || null, abWeight: link.abWeight ?? null,
    openInBrowser: !!link.openInBrowser, health: link.health || null,
    clicks: link.clicks || 0, createdAt: link.createdAt,
    ownerId: link.ownerId || null, createdBy: link.createdBy || null,
    activateAt: link.activateAt || null,
    deactivateAt: link.deactivateAt || null,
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

// ---------- account security: TOTP 2FA + suspicious-login alerts ----------
const BASE32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
function base32Encode(buf) {
  let bits = 0, val = 0, out = "";
  for (const b of buf) { val = (val << 8) | b; bits += 8;
    while (bits >= 5) { out += BASE32[(val >>> (bits - 5)) & 31]; bits -= 5; } }
  if (bits > 0) out += BASE32[(val << (5 - bits)) & 31];
  return out;
}
function base32Decode(s) {
  const clean = String(s || "").toUpperCase().replace(/[^A-Z2-7]/g, "");
  let bits = 0, val = 0; const out = [];
  for (const ch of clean) { val = (val << 5) | BASE32.indexOf(ch); bits += 5;
    if (bits >= 8) { out.push((val >>> (bits - 8)) & 255); bits -= 8; } }
  return Buffer.from(out);
}
function totpCode(secret, counter) {
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(counter));
  const digest = crypto.createHmac("sha1", base32Decode(secret))
    .update(msg).digest();
  const offset = digest[digest.length - 1] & 15;
  const binary = ((digest[offset] & 127) << 24) |
    ((digest[offset + 1] & 255) << 16) | ((digest[offset + 2] & 255) << 8) |
    (digest[offset + 3] & 255);
  return String(binary % 1000000).padStart(6, "0");
}
function verifyTotp(secret, code) {
  const clean = String(code || "").replace(/\s/g, "");
  if (!secret || !/^\d{6}$/.test(clean)) return false;
  const counter = Math.floor(now() / 30000);
  for (const drift of [-1, 0, 1]) {
    const expected = totpCode(secret, counter + drift);
    if (crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(clean)))
      return true;
  }
  return false;
}
const backupCodeHash = (user, code) =>
  sha256(user.id + ":" + String(code).toUpperCase().replace(/[^A-Z0-9]/g, ""));
function makeBackupCodes(user) {
  const chars = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
  const codes = [];
  user.backupCodes = [];
  for (let i = 0; i < 8; i++) {
    let raw = "";
    for (const b of crypto.randomBytes(8)) raw += chars[b % chars.length];
    const code = raw.slice(0, 4) + "-" + raw.slice(4);
    codes.push(code);
    user.backupCodes.push({ hash: backupCodeHash(user, code), usedAt: null });
  }
  return codes;
}
function consumeBackupCode(user, code) {
  const hash = backupCodeHash(user, code);
  const entry = (user.backupCodes || []).find((c) => !c.usedAt &&
    c.hash.length === hash.length &&
    crypto.timingSafeEqual(Buffer.from(c.hash), Buffer.from(hash)));
  if (!entry) return false;
  entry.usedAt = now();
  return true;
}
function verifySecondFactor(user, code) {
  return verifyTotp(user.totpSecret, code) || consumeBackupCode(user, code);
}
const backupCodesRemaining = (user) =>
  (user.backupCodes || []).filter((c) => !c.usedAt).length;
function twoFactorStatus(user) {
  return { enabled: !!user.totpEnabled,
    pending: !!user.totpPendingSecret && !user.totpEnabled,
    enabledAt: user.totpEnabledAt || null,
    backupCodesRemaining: backupCodesRemaining(user),
    hasPassword: !!user.passwordHash,
    lastLogin: user.lastLogin || null,
    knownLogins: (user.knownLogins || []).slice(0, 10).map((k) => ({
      country: k.country, city: k.city, region: k.region,
      device: k.device, browser: k.browser, os: k.os,
      firstSeen: k.firstSeen, lastSeen: k.lastSeen })) };
}
function createTwoFactorChallenge(user, method) {
  const token = crypto.randomBytes(32).toString("hex");
  db.twoFactorChallenges[sha256(token)] = { userId: user.id, method,
    attempts: 0, createdAt: now(), expiresAt: now() + 5 * 60000 };
  persist();
  return token;
}
function maskIp(ip) {
  const s = String(ip || "");
  const v4 = s.match(/^(\d+)\.(\d+)\.\d+\.\d+$/);
  if (v4) return `${v4[1]}.${v4[2]}.x.x`;
  if (s.includes(":")) return s.split(":").slice(0, 2).join(":") + ":…";
  return s ? "hidden" : "unknown";
}
// Security alert email. Fail-open: never block auth on email problems.
async function sendSecurityAlert(user, subject, heading, lines, origin) {
  try {
    const when = new Date().toUTCString();
    await sendEmail(user.email, subject,
      `<div style="font-family:system-ui,sans-serif;max-width:520px;margin:auto">` +
      `<h2>${escapeHtml(heading)}</h2>` +
      `<p>Hi ${escapeHtml(user.name || "there")},</p>` +
      lines.map((l) => `<p>${l}</p>`).join("") +
      `<p>Time: ${when}</p>` +
      `<p>If this was you, no action is needed. If it wasn't, ` +
      `<a href="${origin}/forgot">reset your password</a> now, turn on ` +
      `two-factor authentication in your dashboard account security section, ` +
      `and contact <a href="mailto:support@sniplink.xyz">support@sniplink.xyz</a>.</p>` +
      `<p>— SnipLink security</p></div>`);
  } catch { /* fail open */ }
}
// Record a successful login context; email on new country / device-browser
// combo (never on the first recorded login). Raw IPs are never stored.
async function recordLogin(req, user, method) {
  try {
    const geo = await getGeo(req);
    const ua = parseUserAgent(req.headers["user-agent"]);
    const ip = clientIp(req);
    const ctx = { country: geo.country || null, city: geo.city || null,
      region: geo.region || null, ...ua };
    const known = user.knownLogins || [];
    const isFirst = known.length === 0 && !user.lastLogin;
    const knownCountries = known.map((k) => k.country).filter(Boolean);
    const newCountry = !!ctx.country && knownCountries.length > 0 &&
      !knownCountries.includes(ctx.country);
    const newDevice = known.length > 0 && !known.some((k) =>
      k.device === ctx.device && k.browser === ctx.browser && k.os === ctx.os);
    const fingerprint = sha256([ctx.country, ctx.device, ctx.browser, ctx.os]
      .join("|")).slice(0, 32);
    const existing = known.find((k) => k.fingerprint === fingerprint);
    if (existing) { existing.lastSeen = now(); existing.city = ctx.city;
      existing.region = ctx.region; existing.count = (existing.count || 1) + 1;
      existing.ipHash = ip ? sha256(IP_SALT + ip).slice(0, 32) : null; }
    else known.unshift({ fingerprint, ...ctx, firstSeen: now(),
      lastSeen: now(), count: 1,
      ipHash: ip ? sha256(IP_SALT + ip).slice(0, 32) : null });
    known.sort((a, b) => b.lastSeen - a.lastSeen);
    user.knownLogins = known.slice(0, 20);
    user.lastLogin = { at: now(), ...ctx, method };
    if (!isFirst && (newCountry || newDevice)) {
      const where = [ctx.city, ctx.region, ctx.country].filter(Boolean)
        .join(", ") || "Unknown location";
      await sendSecurityAlert(user, "New sign-in to SnipLink",
        "New sign-in to your SnipLink account",
        [`We noticed a sign-in from a ${newCountry ? "new country" : "new device or browser"}.`,
         `Location: <strong>${escapeHtml(where)}</strong><br>` +
         `Device: <strong>${escapeHtml(ctx.device)} · ${escapeHtml(ctx.browser)} on ${escapeHtml(ctx.os)}</strong><br>` +
         `IP address: <strong>${escapeHtml(maskIp(ip))}</strong><br>` +
         `Sign-in method: <strong>${escapeHtml(method)}</strong>`],
        originOf(req));
    }
  } catch { /* fail open: login must not break on alerting */ }
}

// ---------- payments (USD via Stripe; Paystack dormant) ----------
function parseCheckout(body) {
  let tier = String(body.plan || body.tier || "").toLowerCase();
  let period = String(body.period || body.billingPeriod ||
    body.interval || "").toLowerCase();
  if (tier === "monthly" || tier === "yearly") { period = tier; tier = "pro"; }
  if (tier === "premium") tier = "business";
  if (!tier) tier = "pro";
  if (tier === "enterprise") {
    const err = new Error(
      "Enterprise is custom-priced. Contact support@sniplink.xyz.");
    err.status = 400; throw err;
  }
  if (tier !== "pro" && tier !== "business") {
    const err = new Error("Choose a Pro or Business plan.");
    err.status = 400; throw err;
  }
  period = ["yearly", "annual", "annually", "year"].includes(period)
    ? "yearly" : "monthly";
  const provider = String(body.provider || "").toLowerCase();
  const currency = String(body.currency || "").toLowerCase();
  if (provider === "paystack" || currency === "ngn") {
    const err = new Error(
      "Checkout is in USD via Stripe. Paystack checkout is not enabled.");
    err.status = 400; throw err;
  }
  return { tier, period, provider: "stripe" };
}
function normaliseTierPeriod(tier, period) {
  tier = String(tier || "").toLowerCase();
  period = String(period || "").toLowerCase();
  if (tier === "monthly" || tier === "yearly") { period = tier; tier = "pro"; }
  if (tier === "premium") tier = "business";
  if (tier !== "pro" && tier !== "business") tier = "pro";
  period = period === "yearly" ? "yearly" : "monthly";
  return { tier, period };
}
function activatePlan(user, tier, period, provider, reference) {
  ({ tier, period } = normaliseTierPeriod(tier, period));
  const price = PRICES[tier][period];
  const start = Math.max(now(), user.planExpiresAt || 0);
  user.plan = tier;
  user.planExpiresAt = start + price.days * 86400000;
  const payment = { id: id(), userId: user.id, email: user.email,
    plan: tier, tier, period, provider, reference, at: now(),
    amount: price.usd, currency: "USD" };
  db.payments.push(payment);
  persist();
  return payment;
}
// Legacy alias: activatePremium(user, "monthly"|"yearly", provider, ref)
const activatePremium = (user, plan, provider, reference) =>
  activatePlan(user, plan, null, provider, reference);

async function stripeCheckout(req, user, tier, period) {
  if (!process.env.STRIPE_SECRET_KEY)
    throw new Error("Stripe is not configured. Set STRIPE_SECRET_KEY.");
  const price = PRICES[tier][period];
  const form = new URLSearchParams({
    mode: "payment",
    success_url: `${originOf(req)}/checkout-success?provider=stripe&session_id={CHECKOUT_SESSION_ID}`,
    cancel_url: `${originOf(req)}/pricing`,
    customer_email: user.email,
    "line_items[0][quantity]": "1",
    "line_items[0][price_data][currency]": "usd",
    "line_items[0][price_data][unit_amount]": String(price.usd * 100),
    "line_items[0][price_data][product_data][name]":
      `SnipLink ${PLAN_NAMES[tier]} (${period})`,
    "metadata[userId]": user.id, "metadata[plan]": tier,
    "metadata[tier]": tier, "metadata[period]": period,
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
    activatePlan(user, data.metadata?.plan || "pro",
      data.metadata?.period, "stripe", data.id);
  return true;
}
// Paystack is dormant: no NGN pricing is offered. Verify/webhook below stay
// so any legacy Paystack payment still activates its tier.
async function paystackCheckout() {
  throw new Error(
    "Checkout is in USD via Stripe. Paystack checkout is not enabled.");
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
    activatePlan(user, data.data.metadata?.plan || "pro",
      data.data.metadata?.period, "paystack", reference);
  return true;
}

// ---------- link creation with plan gates ----------
// Pro: custom alias, password/expiry/click limit, title/tags, A/B,
// open-in-browser. Business: geo/device targeting, custom domains,
// link scheduling. Team members create under the workspace owner, using
// the owner's plan, limits and gates.
async function createLink(user, body) {
  const target = validUrl(body.url);
  await checkDestinationSafety(process.env, target);
  const owner = user ? workspaceOwner(user) || user : null;
  let alias = String(body.alias || "").trim().toLowerCase();
  if (alias) {
    requirePlan(owner, "pro", "Custom aliases");
    if (!/^[a-z0-9][a-z0-9_-]{1,39}$/.test(alias))
      throw new Error("Alias must be 2–40 characters: letters, numbers, hyphens, underscores.");
    if (RESERVED.has(alias)) throw new Error("That alias is reserved.");
    if (db.links[alias]) {
      const err = new Error("Alias already taken."); err.status = 409; throw err;
    }
  } else alias = randomAlias();

  const geoRedirects = normaliseGeoRedirects(body.geoRedirects ?? body.geo);
  if (geoRedirects.length) requirePlan(owner, "business", "Geo redirects");
  for (const g of geoRedirects) await checkDestinationSafety(process.env, g.url);
  const deviceRedirects = normaliseDeviceRedirects(body.deviceRedirects);
  if (Object.keys(deviceRedirects).length)
    requirePlan(owner, "business", "Device redirects");
  for (const u of Object.values(deviceRedirects)) await checkDestinationSafety(process.env, u);
  let abVariantUrl = null, abWeight = null;
  if (body.abVariantUrl) {
    requirePlan(owner, "pro", "A/B link rotation");
    abVariantUrl = validUrl(body.abVariantUrl);
    await checkDestinationSafety(process.env, abVariantUrl);
    abWeight = Math.min(100, Math.max(0, Number(body.abWeight ?? 50) || 0));
  }
  let customDomain = null;
  if (body.customDomain) {
    requirePlan(owner, "business", "Custom domains");
    customDomain = String(body.customDomain).trim().toLowerCase();
    const rec = db.customDomains[customDomain];
    if (!rec || rec.ownerId !== owner.id || !rec.verified)
      throw new Error("That custom domain is not verified on your account yet.");
  }
  if (body.password) requirePlan(owner, "pro", "Password-protected links");
  if (body.expiresAt) requirePlan(owner, "pro", "Link expiry");
  if (body.clickLimit) requirePlan(owner, "pro", "Click limits");
  if (body.title || (body.tags && body.tags.length))
    requirePlan(owner, "pro", "Titles and tags");
  if (body.openInBrowser) requirePlan(owner, "pro", "Open-in-browser links");
  const activateAt = parseDateValue(body.activateAt, "activateAt");
  const deactivateAt = parseDateValue(body.deactivateAt, "deactivateAt");
  if (activateAt || deactivateAt)
    requirePlan(owner, "business", "Link scheduling");
  if (activateAt && deactivateAt && deactivateAt <= activateAt)
    throw new Error("deactivateAt must be after activateAt.");

  if (owner) {
    const plan = normalizedPlan(owner);
    const limit = plan === "free" ? FREE_LINK_LIMIT
      : plan === "pro" ? PRO_LINK_LIMIT : null;
    if (limit !== null) {
      const monthStart = new Date();
      monthStart.setDate(1); monthStart.setHours(0, 0, 0, 0);
      const mine = Object.values(db.links).filter((l) =>
        l.ownerId === owner.id && l.createdAt >= monthStart.getTime()).length;
      if (mine >= limit) {
        const next = plan === "free" ? "pro" : "business";
        const err = new Error(
          `${PLAN_NAMES[plan]} plan limit reached (${limit} links/month). ` +
          `Upgrade to ${PLAN_NAMES[next]} for more links.`);
        err.status = 402; err.code = "PLAN_REQUIRED";
        err.requiredPlan = next; throw err;
      }
    }
  }

  const expiresAt = parseDateValue(body.expiresAt, "expiresAt");
  const link = {
    alias, url: target, ownerId: owner ? owner.id : null,
    createdBy: user ? user.id : null,
    title: body.title ? String(body.title).slice(0, 120) : null,
    tags: Array.isArray(body.tags) ? body.tags.slice(0, 10).map(String) : [],
    geoRedirects, deviceRedirects, abVariantUrl, abWeight, customDomain,
    openInBrowser: !!body.openInBrowser,
    activateAt, deactivateAt,
    health: null, clicks: 0, events: [], createdAt: now(),
    expiresAt, clickLimit: body.clickLimit ? Number(body.clickLimit) : null,
    passwordHash: body.password ? hashPassword(String(body.password)) : null,
    banned: false,
  };
  db.links[alias] = link;
  persist();
  return link;
}
async function applyLinkEdit(link, body, user, gateUser) {
  const gate = gateUser || user;
  if (body.url) { link.url = validUrl(body.url); await checkDestinationSafety(process.env, link.url); }
  if (body.title !== undefined) {
    if (body.title) requirePlan(gate, "pro", "Titles and tags");
    link.title = body.title ? String(body.title).slice(0, 120) : null;
  }
  if (body.tags !== undefined) {
    if (Array.isArray(body.tags) && body.tags.length)
      requirePlan(gate, "pro", "Titles and tags");
    link.tags = Array.isArray(body.tags) ? body.tags.slice(0, 10).map(String) : [];
  }
  if (body.geoRedirects !== undefined) {
    const rules = normaliseGeoRedirects(body.geoRedirects);
    if (rules.length) requirePlan(gate, "business", "Geo redirects");
    link.geoRedirects = rules;
    for (const g of link.geoRedirects) await checkDestinationSafety(process.env, g.url);
  }
  if (body.deviceRedirects !== undefined) {
    const rules = normaliseDeviceRedirects(body.deviceRedirects);
    if (Object.keys(rules).length)
      requirePlan(gate, "business", "Device redirects");
    link.deviceRedirects = rules;
    for (const u of Object.values(link.deviceRedirects)) await checkDestinationSafety(process.env, u);
  }
  if (body.abVariantUrl !== undefined) {
    if (body.abVariantUrl) requirePlan(gate, "pro", "A/B link rotation");
    link.abVariantUrl = body.abVariantUrl ? validUrl(body.abVariantUrl) : null;
    if (link.abVariantUrl) await checkDestinationSafety(process.env, link.abVariantUrl);
  }
  if (body.abWeight !== undefined)
    link.abWeight = Math.min(100, Math.max(0, Number(body.abWeight) || 0));
  if (body.openInBrowser !== undefined) {
    if (body.openInBrowser) requirePlan(gate, "pro", "Open-in-browser links");
    link.openInBrowser = !!body.openInBrowser;
  }
  if (body.customDomain !== undefined) {
    if (!body.customDomain) link.customDomain = null;
    else {
      requirePlan(gate, "business", "Custom domains");
      const domain = String(body.customDomain).trim().toLowerCase();
      const rec = db.customDomains[domain];
      if (!rec || !rec.verified ||
          (rec.ownerId !== link.ownerId && (!user || user.role !== "admin")))
        throw new Error("That custom domain is not verified on your account yet.");
      link.customDomain = domain;
    }
  }
  if (body.expiresAt !== undefined) {
    if (body.expiresAt) requirePlan(gate, "pro", "Link expiry");
    link.expiresAt = parseDateValue(body.expiresAt, "expiresAt");
  }
  if (body.clickLimit !== undefined) {
    if (body.clickLimit) requirePlan(gate, "pro", "Click limits");
    link.clickLimit = body.clickLimit ? Number(body.clickLimit) : null;
  }
  if (body.password !== undefined) {
    if (body.password) requirePlan(gate, "pro", "Password-protected links");
    link.passwordHash = body.password ? hashPassword(String(body.password)) : null;
  }
  if (body.activateAt !== undefined) {
    const value = parseDateValue(body.activateAt, "activateAt");
    if (value) requirePlan(gate, "business", "Link scheduling");
    link.activateAt = value;
  }
  if (body.deactivateAt !== undefined) {
    const value = parseDateValue(body.deactivateAt, "deactivateAt");
    if (value) requirePlan(gate, "business", "Link scheduling");
    link.deactivateAt = value;
  }
  if (link.activateAt && link.deactivateAt &&
      link.deactivateAt <= link.activateAt)
    throw new Error("deactivateAt must be after activateAt.");
}
function schedulePage(link, scheduled) {
  const when = scheduled ? link.activateAt : link.deactivateAt;
  const date = when ? new Date(when).toUTCString() : "";
  const title = scheduled ? "This link is scheduled" : "This link is no longer active";
  const body = scheduled
    ? `This SnipLink will become active on ${escapeHtml(date)}. Please check back then.`
    : `This SnipLink stopped being active${date ? " on " + escapeHtml(date) : ""}.`;
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title} — SnipLink</title>
<style>body{font-family:system-ui,sans-serif;background:#dff2fa;color:#17303f;display:grid;place-items:center;min-height:100vh;margin:0}
.card{background:#fff;padding:28px 22px;border-radius:18px;max-width:400px;width:calc(100% - 32px);box-sizing:border-box;overflow-wrap:break-word;box-shadow:0 12px 32px rgba(27,79,114,.12);text-align:center}
.hint{color:#5b7183;line-height:1.55}</style></head>
<body><div class="card"><h2>${title}</h2><p class="hint">${body}</p></div></body></html>`;
}
function interstitialPage(destination) {
  const dest = escapeHtml(destination);
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Open in browser — SnipLink</title>
<style>body{font-family:system-ui,sans-serif;background:#dff2fa;color:#17303f;display:grid;place-items:center;min-height:100vh;margin:0}
.card{background:#fff;padding:28px 22px;border-radius:18px;max-width:400px;width:calc(100% - 32px);box-sizing:border-box;overflow-wrap:break-word;box-shadow:0 12px 32px rgba(27,79,114,.12);text-align:center}
a.btn{display:block;padding:15px;min-height:24px;margin:12px 0;background:#1b4f72;color:#fff;border-radius:10px;font-weight:700;text-decoration:none}
a.alt{background:#d9a05b}.hint{color:#5b7183;font-size:.92rem;line-height:1.55}</style></head>
<body><div class="card"><h2>Open in your browser</h2>
<p class="hint">You're viewing this inside an app's built-in browser, which can break logins, payments and downloads. Tap the <strong>⋯</strong> or share menu and choose <strong>“Open in browser”</strong> (Chrome/Safari).</p>
<a class="btn" href="${dest}" target="_blank" rel="noopener">Open destination</a>
<a class="btn alt" href="${dest}">Continue here anyway</a>
<p class="hint" style="word-break:break-all">${dest}</p></div></body></html>`;
}
function bioPage(user, links, origin) {
  const items = links.map((l) =>
    `<a class="bio-link" href="${origin}/${escapeHtml(l.alias)}">${escapeHtml(l.title || l.alias)}</a>`).join("");
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<title>${escapeHtml(user.bioTitle || user.name)} — SnipLink</title>
<meta name="description" content="${escapeHtml(user.bioText || "")}">
<link rel="canonical" href="${origin}/bio/${escapeHtml(user.username)}">
<style>body{font-family:system-ui,sans-serif;background:linear-gradient(160deg,#dff2fa,#fff7ea);color:#17303f;margin:0;min-height:100vh}
*{box-sizing:border-box}body{overflow-x:clip}.wrap{max-width:520px;margin:0 auto;padding:40px 18px calc(40px + env(safe-area-inset-bottom));text-align:center}h1{font-size:clamp(1.6rem,7vw,2.2rem);line-height:1.2;overflow-wrap:break-word}p{line-height:1.55;overflow-wrap:break-word}
.avatar{width:84px;height:84px;border-radius:50%;background:#0284c7;color:#fff;font-size:36px;font-weight:800;display:grid;place-items:center;margin:0 auto 14px}
.bio-link{display:flex;align-items:center;justify-content:center;min-height:56px;background:#fff;border:1.5px solid #dbeafe;border-radius:14px;padding:15px 16px;overflow-wrap:anywhere;margin:12px 0;font-weight:700;color:#075985;text-decoration:none}
footer{color:#5b7183;font-size:.85rem;margin-top:36px}footer a{color:#075985}</style></head>
<body><div class="wrap"><div class="avatar">${escapeHtml((user.name || "S").slice(0,1).toUpperCase())}</div>
<h1>${escapeHtml(user.bioTitle || user.name)}</h1>
${user.bioText ? `<p>${escapeHtml(user.bioText)}</p>` : ""}
${items || "<p>No links yet.</p>"}
<footer>Powered by <a href="${origin}">SnipLink</a></footer></div></body></html>`;
}
async function verifyDomainTxt(domain, token) {
  try {
    const res = await fetch(
      `https://cloudflare-dns.com/dns-query?name=_sniplink.${encodeURIComponent(domain)}&type=TXT`,
      { headers: { accept: "application/dns-json" }, signal: AbortSignal.timeout(4000) });
    const data = await res.json();
    return (data.Answer || []).some((a) =>
      String(a.data).replace(/"/g, "").includes(`sniplink-verify=${token}`));
  } catch { return false; }
}
async function runScheduledChecks() {
  let checked = 0, broken = 0, alerted = 0, pruned = 0;
  for (const link of Object.values(db.links)) {
    ensureAgg(link); // backfill aggregates before pruning stored events
    const before = (link.events || []).length;
    const cutoff = now() - EVENT_RETENTION_MS;
    link.events = (link.events || []).filter((e) => new Date(e.at).getTime() >= cutoff);
    if (link.events.length !== before) pruned++;
    const owner = link.ownerId ? db.users[link.ownerId] : null;
    if (!owner || !hasPlan(owner, "pro") || link.banned) continue;
    checked++;
    let status = null, ok = false;
    try {
      let res = await fetch(link.url, { method: "HEAD", redirect: "follow",
        signal: AbortSignal.timeout(6000),
        headers: { "User-Agent": "SnipLink-LinkChecker/1.0" } });
      if (res.status === 405 || res.status === 501)
        res = await fetch(link.url, { method: "GET", redirect: "follow",
          signal: AbortSignal.timeout(6000),
          headers: { "User-Agent": "SnipLink-LinkChecker/1.0" } });
      status = res.status; ok = res.status < 400;
    } catch { ok = false; }
    const wasBroken = link.health && link.health.status === "broken";
    link.health = { status: ok ? "ok" : "broken", httpStatus: status, checkedAt: now() };
    if (!ok) {
      broken++;
      if (!wasBroken) {
        const sent = await sendEmail(owner.email,
          `⚠️ Your SnipLink /${link.alias} destination looks broken`,
          `<p>Hi ${escapeHtml(owner.name)},</p><p>Our daily check could not reach the destination of ` +
          `<strong>sniplink.xyz/${escapeHtml(link.alias)}</strong> (${escapeHtml(link.url)})` +
          `${status ? ` — it returned HTTP ${status}` : ""}.</p>` +
          `<p>Please check the destination or update the link in your dashboard.</p>`);
        if (sent) alerted++;
      }
    }
  }
  persist();
  return { checked, broken, alerted, pruned };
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
        features: ["25 links/month", "Basic link shortening",
          "Random aliases", "Basic click stats", "Standard QR codes"] },
      pro: { name: "Pro", prices: PRICES.pro, linkLimitPerMonth: PRO_LINK_LIMIT,
        features: ["500 links/month", "Custom aliases", "Full analytics",
          "QR code customisation", "UTM builder", "CSV exports",
          "Password-protected links", "Link expiry & click limits",
          "Titles & tags", "A/B link rotation", "Link-in-bio page",
          "Open-in-browser links", "Broken-link alerts"] },
      business: { name: "Business", prices: PRICES.business,
        linkLimitPerMonth: null,
        features: ["Unlimited links", "Everything in Pro", "Custom domains",
          "Bulk shortening", "Team members", "Geo redirects",
          "Device redirects", "API keys", "Link scheduling"] },
      enterprise: { name: "Enterprise", custom: true,
        contact: "support@sniplink.xyz", linkLimitPerMonth: null,
        features: ["Unlimited links", "Everything in Business",
          "Custom pricing", "Contact support@sniplink.xyz"] },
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
          plan: isAdmin ? "business" : "free", planExpiresAt: null,
          banned: false, apiKeys: [], createdAt: now() };
        db.users[user.id] = user;
      } else if (!user.googleId) user.googleId = profile.sub;
      if (user.banned) return fail(res, 403, "This account has been banned.");
      claimTeamInvites(user);
      if (user.totpEnabled) {
        const challenge = createTwoFactorChallenge(user, "google");
        res.writeHead(302, { Location:
          `${originOf(req)}/login?challenge=${challenge}` });
        return res.end();
      }
      await recordLogin(req, user, "google");
      const token = createSession(req, res, user.id);
      persist();
      // Fragment handoff for iOS Safari (see worker.js): app.js exchanges
      // the token same-origin via POST /api/auth/session to re-set cookie.
      const next = user.role === "admin" ? "/admin" : "/dashboard";
      res.writeHead(302, { Location:
        `${originOf(req)}/login?google=1#session=${token}&next=${next}` });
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
        plan: isAdmin ? "business" : "free", planExpiresAt: null,
        banned: false, apiKeys: [], createdAt: now() };
      db.users[user.id] = user;
      delete db.pendingSignups[email];
      claimTeamInvites(user);
      await recordLogin(req, user, "signup");
      const sessionToken = createSession(req, res, user.id);
      persist();
      return sendJson(res, 201, { user: publicUser(user), sessionToken });
    }
    if (pathname === "/api/auth/login" && method === "POST") {
      if (rateLimited("login:" + clientIp(req), 20, 900000))
        return fail(res, 429, "Too many login attempts. Try again later.");
      const body = await readBody(req);
      const user = findUserByEmail(body.email);
      if (!user || !verifyPassword(String(body.password || ""), user.passwordHash))
        return fail(res, 401, "Wrong email or password.");
      if (user.banned) return fail(res, 403, "This account has been banned.");
      claimTeamInvites(user);
      if (user.totpEnabled) {
        const challenge = createTwoFactorChallenge(user, "password");
        return sendJson(res, 200, { requires2fa: true, challenge,
          expiresInSeconds: 300,
          message: "Enter the 6-digit code from your authenticator app, or a backup code." });
      }
      await recordLogin(req, user, "password");
      const sessionToken = createSession(req, res, user.id);
      persist();
      return sendJson(res, 200, { user: publicUser(user), sessionToken });
    }
    if (pathname === "/api/auth/login/2fa" && method === "POST") {
      if (rateLimited("login2fa:" + clientIp(req), 10, 900000))
        return fail(res, 429, "Too many attempts. Try again later.");
      const body = await readBody(req);
      const key = sha256(String(body.challenge || ""));
      const challenge = db.twoFactorChallenges[key];
      if (!challenge || challenge.expiresAt < now()) {
        if (challenge) { delete db.twoFactorChallenges[key]; persist(); }
        return fail(res, 401, "This sign-in attempt has expired. Log in again.");
      }
      const user = db.users[challenge.userId];
      if (!user || !user.totpEnabled) {
        delete db.twoFactorChallenges[key]; persist();
        return fail(res, 401, "This sign-in attempt is no longer valid. Log in again.");
      }
      if (user.banned) return fail(res, 403, "This account has been banned.");
      if (!verifySecondFactor(user, body.code)) {
        challenge.attempts++;
        if (challenge.attempts >= 5) delete db.twoFactorChallenges[key];
        persist();
        return fail(res, 401, "Incorrect code. Check your authenticator app and try again.");
      }
      delete db.twoFactorChallenges[key];
      claimTeamInvites(user);
      await recordLogin(req, user, challenge.method + "+2fa");
      const sessionToken = createSession(req, res, user.id);
      persist();
      return sendJson(res, 200, { user: publicUser(user), sessionToken,
        backupCodesRemaining: backupCodesRemaining(user) });
    }

    if (pathname === "/api/auth/logout" && method === "POST") {
      for (const token of sessionTokens(req))
        delete db.sessions[sha256(token)];
      res.setHeader("Set-Cookie", sessionCookie(req, "", 0));
      persist();
      return sendJson(res, 200, { ok: true });
    }

    if (pathname === "/api/auth/session" && method === "POST") {
      if (rateLimited("session:" + clientIp(req), 20, 900000))
        return fail(res, 429, "Too many attempts. Try again later.");
      const body = await readBody(req);
      const token = String(body.token || "");
      const found = lookupSession(token);
      if (!found)
        return fail(res, 401, "This sign-in session is invalid or has expired. Log in again.");
      if (found.user.banned)
        return fail(res, 403, "This account has been banned.");
      claimTeamInvites(found.user);
      db.sessions[sha256(token)].expiresAt = now() + SESSION_DAYS * 86400000;
      res.setHeader("Set-Cookie", sessionCookie(req, token, SESSION_DAYS));
      persist();
      return sendJson(res, 200,
        { user: publicUser(found.user), sessionToken: token });
    }

    if (pathname === "/api/me" && method === "GET") {
      const user = currentUser(req);
      if (user) claimTeamInvites(user);
      let sessionToken;
      if (user && !user.banned && !req.headers["x-api-key"]) {
        const token = parseCookies(req).sniplink_session;
        const found = token ? lookupSession(token) : null;
        if (found) {
          res.setHeader("Set-Cookie", sessionCookie(req, token,
            (found.expiresAt - now()) / 86400000));
          // Bootstrap the bearer fallback for existing cookie sessions.
          sessionToken = token;
        }
      }
      return sendJson(res, 200, { user: publicUser(user),
        ...(sessionToken ? { sessionToken } : {}) });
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
        const resetUrl = `${originOf(req)}/reset?token=${token}`;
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
      for (const [k, c] of Object.entries(db.twoFactorChallenges))
        if (c.userId === user.id) delete db.twoFactorChallenges[k];
      persist();
      await sendSecurityAlert(user, "Your SnipLink password was changed",
        "Your SnipLink password was changed",
        ["Your password was just reset and all existing sessions were signed out."],
        originOf(req));
      return sendJson(res, 200, { ok: true });
    }


    // ----- abuse reports (public) -----
    if (pathname === "/api/report-abuse" && method === "POST") {
      if (rateLimited("abuse:" + clientIp(req), 10, 3600000))
        return fail(res, 429, "Too many reports. Try again later.");
      const body = await readBody(req);
      const reported = String(body.url || "").trim().slice(0, 500);
      if (!reported) return fail(res, 400, "Tell us which link you are reporting.");
      const report = { id: id(), url: reported,
        reason: ["phishing","malware","spam","fraud","other"].includes(body.reason) ? body.reason : "other",
        details: String(body.details || "").slice(0, 2000),
        email: validEmail(body.email) ? String(body.email).trim().toLowerCase() : null,
        status: "open", createdAt: now() };
      db.abuseReports.push(report); persist();
      return sendJson(res, 201, { ok: true, id: report.id });
    }
    const bioMatch = pathname.match(/^\/bio\/([a-z0-9_-]+)$/i);
    if (bioMatch && method === "GET") {
      const username = bioMatch[1].toLowerCase();
      const owner = Object.values(db.users).find((u) => u.username === username && !u.banned);
      if (!owner || !hasPlan(owner, "pro")) {
        res.writeHead(404, { "Content-Type": MIME[".html"] });
        return res.end(fs.readFileSync(path.join(ROOT, "404.html")));
      }
      const ordered = (owner.bioLinks || [])
        .map((a) => db.links[a]).filter((l) => l && l.ownerId === owner.id && !l.banned);
      res.writeHead(200, { "Content-Type": MIME[".html"] });
      return res.end(bioPage(owner, ordered, originOf(req)));
    }

    // ----- guest shorten (landing page, TinyURL-style) -----
    if (pathname === "/api/guest/shorten" && method === "POST") {
      if (rateLimited("guest:" + clientIp(req), 10, 3600000) ||
          rateLimited("guestday:" + clientIp(req), 30, 86400000))
        return fail(res, 429, "Guest limit reached. Create a free account for more links.");
      const body = await readBody(req);
      const link = await createLink(null, { url: body.url });
      return sendJson(res, 201, { link: publicLink(req, link) });
    }

    // ----- my links -----
    const user = currentUser(req);
    const requireUser = () => {
      if (!user) { fail(res, 401, "Log in first."); return false; }
      if (user.banned) { fail(res, 403, "This account has been banned."); return false; }
      return true;
    };

    // ----- account password (create for Google-only / change; session only) -----
    if (pathname === "/api/account/password" && method === "POST") {
      if (!requireUser()) return;
      if (req.headers["x-api-key"])
        return fail(res, 403, "Password settings need a browser session, not an API key.");
      if (rateLimited("password:" + user.id, 10, 3600000))
        return fail(res, 429, "Too many password requests. Try again later.");
      const body = await readBody(req).catch(() => ({}));
      const newPassword = String(body.newPassword || "");
      if (newPassword.length < 8)
        return fail(res, 400, "Password must be at least 8 characters.");
      const hadPassword = !!user.passwordHash;
      if (hadPassword &&
          !verifyPassword(String(body.currentPassword || ""), user.passwordHash))
        return fail(res, 401, "Your current password is incorrect.");
      user.passwordHash = hashPassword(newPassword);
      // Sign out every other session; keep the current one(s) presented here.
      const keep = new Set(sessionTokens(req).map((token) => sha256(token)));
      for (const [k, s] of Object.entries(db.sessions))
        if (s.userId === user.id && !keep.has(k)) delete db.sessions[k];
      persist();
      await sendSecurityAlert(user,
        hadPassword ? "Your SnipLink password was changed"
          : "A password was created for your SnipLink account",
        hadPassword ? "Your SnipLink password was changed"
          : "A password was created for your account",
        [hadPassword
          ? "Your password was just changed in Settings. Other signed-in sessions were signed out."
          : "A password was just created in Settings, so you can now sign in with your email and password as well as Google. Other signed-in sessions were signed out."],
        originOf(req));
      return sendJson(res, 200, { ok: true, hasPassword: true,
        created: !hadPassword, user: publicUser(user) });
    }

    // ----- delete account (danger zone; browser session only) -----
    if (pathname === "/api/account/delete" && method === "POST") {
      if (!requireUser()) return;
      if (req.headers["x-api-key"])
        return fail(res, 403, "Deleting your account needs a browser session, not an API key.");
      if (rateLimited("delete-account:" + user.id, 5, 3600000))
        return fail(res, 429, "Too many delete-account requests. Try again later.");
      if (user.role === "admin")
        return fail(res, 403, "Admin accounts can't be deleted here — this protects the platform. Transfer admin access first, or contact support@sniplink.xyz.");
      const body = await readBody(req).catch(() => ({}));
      if (String(body.confirm || "") !== "DELETE")
        return fail(res, 400, "Type DELETE to confirm account deletion.");
      const byPassword = !!body.password && !!user.passwordHash &&
        verifyPassword(String(body.password), user.passwordHash);
      const byCode = !!body.code && !!user.totpEnabled &&
        verifySecondFactor(user, body.code);
      if (user.totpEnabled) {
        if (!byPassword && !byCode)
          return fail(res, 401, user.passwordHash
            ? "Enter your password or a valid authenticator / backup code to delete your account."
            : "Enter a valid authenticator / backup code to delete your account.");
      } else if (user.passwordHash && !byPassword) {
        return fail(res, 401, "Your password is incorrect.");
      }
      // Goodbye/security email first, fail-open.
      try {
        await sendEmail(user.email, "Your SnipLink account was deleted",
          `<div style="font-family:system-ui,sans-serif;max-width:520px;margin:auto">` +
          `<h2>Your SnipLink account was deleted</h2>` +
          `<p>Hi ${escapeHtml(user.name || "there")},</p>` +
          `<p>Your SnipLink account, links, link-in-bio page and custom domains ` +
          `have been permanently deleted, as requested in Settings.</p>` +
          `<p>Time: ${new Date().toUTCString()}</p>` +
          `<p>If this wasn't you, contact ` +
          `<a href="mailto:support@sniplink.xyz">support@sniplink.xyz</a> straight away.</p>` +
          `<p>— SnipLink</p></div>`);
      } catch { /* fail open */ }
      // Team cleanup: drop from other owners' teams; detach own members.
      for (const other of Object.values(db.users)) {
        if (other.id === user.id) continue;
        if (other.teamMembers)
          other.teamMembers = other.teamMembers.filter(
            (m) => m.userId !== user.id && m.email !== user.email);
        if (other.teamOf && other.teamOf.ownerId === user.id)
          other.teamOf = null;
      }
      for (const [alias, link] of Object.entries(db.links))
        if (link.ownerId === user.id) delete db.links[alias];
      for (const [domain, rec] of Object.entries(db.customDomains))
        if (rec.ownerId === user.id) delete db.customDomains[domain];
      for (const [k, s] of Object.entries(db.sessions))
        if (s.userId === user.id) delete db.sessions[k];
      for (const [k, r] of Object.entries(db.resets))
        if (r.userId === user.id) delete db.resets[k];
      for (const [k, c] of Object.entries(db.twoFactorChallenges))
        if (c.userId === user.id) delete db.twoFactorChallenges[k];
      delete db.pendingSignups[user.email];
      delete db.users[user.id];
      persist();
      res.setHeader("Set-Cookie", sessionCookie(req, "", 0));
      return sendJson(res, 200, { ok: true, deleted: true });
    }

    // ----- account security (2FA; browser session only, not API keys) -----
    if (pathname.startsWith("/api/account/2fa")) {
      if (!requireUser()) return;
      if (req.headers["x-api-key"])
        return fail(res, 403, "Two-factor settings need a browser session, not an API key.");
      if (pathname === "/api/account/2fa" && method === "GET")
        return sendJson(res, 200, twoFactorStatus(user));
      if (rateLimited("2fa:" + user.id, 20, 3600000))
        return fail(res, 429, "Too many two-factor requests. Try again later.");
      const body = await readBody(req).catch(() => ({}));
      if (pathname === "/api/account/2fa/setup" && method === "POST") {
        if (user.totpEnabled)
          return fail(res, 409, "Two-factor authentication is already on. Disable it first to set up a new authenticator.");
        const secret = base32Encode(crypto.randomBytes(20));
        user.totpPendingSecret = secret;
        user.totpPendingAt = now();
        persist();
        const label = encodeURIComponent("SnipLink:" + user.email);
        const otpauthUrl = `otpauth://totp/${label}?secret=${secret}` +
          `&issuer=SnipLink&algorithm=SHA1&digits=6&period=30`;
        return sendJson(res, 200, { secret,
          manualKey: secret.replace(/(.{4})/g, "$1 ").trim(),
          otpauthUrl, issuer: "SnipLink", account: user.email,
          message: "Add this key to your authenticator app, then enter a 6-digit code to turn 2FA on." });
      }
      if (pathname === "/api/account/2fa/enable" && method === "POST") {
        if (user.totpEnabled)
          return fail(res, 409, "Two-factor authentication is already on.");
        if (!user.totpPendingSecret ||
            now() - (user.totpPendingAt || 0) > 30 * 60000)
          return fail(res, 400, "Start two-factor setup again — the setup key has expired.");
        if (!verifyTotp(user.totpPendingSecret, body.code))
          return fail(res, 401, "Incorrect code. Check your authenticator app and try again.");
        user.totpSecret = user.totpPendingSecret;
        user.totpPendingSecret = null; user.totpPendingAt = null;
        user.totpEnabled = true; user.totpEnabledAt = now();
        const backupCodes = makeBackupCodes(user);
        persist();
        await sendSecurityAlert(user,
          "Two-factor authentication turned on for SnipLink",
          "Two-factor authentication is on",
          ["An authenticator app is now required to sign in to your account."],
          originOf(req));
        return sendJson(res, 200, { enabled: true, backupCodes,
          message: "Save these backup codes somewhere safe. Each works once if you lose your authenticator." });
      }
      if (pathname === "/api/account/2fa/disable" && method === "POST") {
        if (!user.totpEnabled)
          return fail(res, 400, "Two-factor authentication is not on.");
        const byPassword = !!body.password && !!user.passwordHash &&
          verifyPassword(String(body.password), user.passwordHash);
        const byCode = !!body.code && verifySecondFactor(user, body.code);
        if (!byPassword && !byCode)
          return fail(res, 401, "Enter your password or a valid authenticator / backup code to turn 2FA off.");
        user.totpSecret = null; user.totpPendingSecret = null;
        user.totpPendingAt = null; user.totpEnabled = false;
        user.totpEnabledAt = null; user.backupCodes = [];
        for (const [k, c] of Object.entries(db.twoFactorChallenges))
          if (c.userId === user.id) delete db.twoFactorChallenges[k];
        persist();
        await sendSecurityAlert(user,
          "Two-factor authentication turned off for SnipLink",
          "Two-factor authentication was turned off",
          ["Your account now signs in with password or Google only."],
          originOf(req));
        return sendJson(res, 200, { enabled: false });
      }
      return fail(res, 404, "Not found.");
    }

    if (pathname === "/api/links" && method === "POST") {
      if (!requireUser()) return;
      if (rateLimited("create:" + user.id, 120, 3600000))
        return fail(res, 429, "Too many links created. Try again later.");
      const body = await readBody(req);
      const link = await createLink(user, body);
      return sendJson(res, 201, { link: publicLink(req, link) });
    }
    if (pathname === "/api/bulk" && method === "POST") {
      if (!requireUser()) return;
      if (rateLimited("bulk:" + user.id, 20, 3600000))
        return fail(res, 429, "Too many bulk requests. Try again later.");
      requirePlan(workspaceOwner(user) || user, "business", "Bulk shortening");
      const body = await readBody(req);
      const urls = Array.isArray(body.urls) ? body.urls.slice(0, 100) : [];
      if (!urls.length) return fail(res, 400, "Send a list of URLs.");
      const created = [], errors = [];
      for (const u of urls) {
        try {
          created.push(publicLink(req, await createLink(user,
            typeof u === "string" ? { url: u } : u)));
        } catch (e) {
          errors.push({ url: typeof u === "string" ? u : u && u.url,
            error: e.message });
        }
      }
      return sendJson(res, 201, { links: created, errors });
    }
    if (pathname === "/api/my/links" && method === "GET") {
      if (!requireUser()) return;
      const wsOwner = workspaceOwner(user);
      const ownerIds = new Set([user.id, wsOwner && wsOwner.id].filter(Boolean));
      const mine = Object.values(db.links)
        .filter((l) => ownerIds.has(l.ownerId))
        .sort((a, b) => b.createdAt - a.createdAt)
        .map((l) => ({ ...publicLink(req, l),
          shared: l.ownerId !== user.id, ownerId: l.ownerId }));
      return sendJson(res, 200, { links: mine, plan: publicUser(user).plan,
        workspaceOwnerId: wsOwner ? wsOwner.id : user.id,
        workspacePlan: wsOwner ? normalizedPlan(wsOwner) : null });
    }

    // ----- UTM builder (Pro) -----
    if (pathname === "/api/utm/build" && method === "POST") {
      if (!requireUser()) return;
      requirePlan(user, "pro", "UTM builder");
      const body = await readBody(req);
      const target = validUrl(body.url);
      await checkDestinationSafety(process.env, target);
      const tagged = new URL(target);
      const utm = {};
      for (const key of ["source", "medium", "campaign", "term", "content"]) {
        const value = String(body[key] || "").trim().slice(0, 200);
        if (value) { tagged.searchParams.set("utm_" + key, value); utm[key] = value; }
      }
      return sendJson(res, 200, { url: tagged.href, utm });
    }

    // ----- CSV exports (Pro, own account; rows include team links) -----
    if (pathname === "/api/export/links.csv" && method === "GET") {
      if (!requireUser()) return;
      requirePlan(user, "pro", "CSV exports");
      const wsOwner = workspaceOwner(user);
      const ownerIds = new Set([user.id, wsOwner && wsOwner.id].filter(Boolean));
      const rows = [["alias", "shortUrl", "destination", "title", "clicks",
        "createdAt"]];
      for (const l of Object.values(db.links)
          .filter((x) => ownerIds.has(x.ownerId))
          .sort((a, b) => b.createdAt - a.createdAt)) {
        const pub = publicLink(req, l);
        rows.push([l.alias, pub.shortUrl, l.url, l.title || "", l.clicks || 0,
          l.createdAt ? new Date(l.createdAt).toISOString() : ""]);
      }
      res.writeHead(200, { "Content-Type": "text/csv; charset=utf-8",
        "Content-Disposition": 'attachment; filename="sniplink-links.csv"' });
      return res.end(toCsv(rows));
    }
    const linkCsv = pathname.match(
      /^\/api\/(?:links|my\/links)\/([a-z0-9_-]+)\/export\.csv$/i);
    if (linkCsv && method === "GET") {
      if (!requireUser()) return;
      requirePlan(user, "pro", "CSV exports");
      const link = db.links[linkCsv[1].toLowerCase()];
      if (!link || !linkAccess(user, link).canView)
        return fail(res, 404, "Link not found.");
      const rows = [["timestamp", "country", "region", "city", "referrer",
        "device", "browser", "os", "utmSource", "utmMedium", "utmCampaign",
        "continent", "matchedRule", "variant", "destination"]];
      for (const e of link.events || [])
        rows.push([e.at || "", e.country || "", e.region || "", e.city || "",
          e.referrer || "", e.device || "", e.browser || "", e.os || "",
          e.utmSource || "", e.utmMedium || "", e.utmCampaign || "",
          e.continent || "", e.matchedRule || "", e.variant || "",
          e.destination || ""]);
      res.writeHead(200, { "Content-Type": "text/csv; charset=utf-8",
        "Content-Disposition":
          `attachment; filename="sniplink-${link.alias}-clicks.csv"` });
      return res.end(toCsv(rows));
    }

    // ----- team members (Business owner invites) -----
    if (pathname === "/api/team/invite" && method === "POST") {
      if (!requireUser()) return;
      requirePlan(user, "business", "Team access");
      const body = await readBody(req);
      const email = String(body.email || "").trim().toLowerCase();
      if (!validEmail(email)) return fail(res, 400, "Enter a valid email address.");
      if (email === user.email)
        return fail(res, 400, "You can't invite yourself.");
      const role = body.role === "admin" ? "admin" : "member";
      user.teamMembers = user.teamMembers || [];
      let member = user.teamMembers.find((m) => m.email === email);
      const invitee = findUserByEmail(email);
      if (!member) {
        member = { email, role, status: "invited", userId: null,
          invitedAt: now() };
        user.teamMembers.push(member);
      }
      member.role = role;
      member.invitedAt = member.invitedAt || now();
      if (invitee) {
        member.status = "active"; member.userId = invitee.id;
        invitee.teamOf = { ownerId: user.id, role };
      } else {
        member.status = "invited"; member.userId = null;
      }
      persist();
      return sendJson(res, 201, { member: { ...member },
        members: user.teamMembers, teamMembers: user.teamMembers });
    }
    if (pathname === "/api/team" && method === "GET") {
      if (!requireUser()) return;
      claimTeamInvites(user);
      const wsOwner = workspaceOwner(user);
      const owner = wsOwner || user;
      const members = owner.teamMembers || [];
      const mine = members.find((m) => m.email === user.email);
      const myRole = owner.id === user.id ? "owner"
        : (user.teamOf && user.teamOf.role) || (mine && mine.role) || null;
      return sendJson(res, 200, { owner: publicUser(owner), members,
        teamMembers: members, myRole, workspaceOwnerId: owner.id,
        isOwner: owner.id === user.id });
    }
    const teamDelete = pathname.match(/^\/api\/team\/members\/(.+)$/);
    if (teamDelete && method === "DELETE") {
      if (!requireUser()) return;
      let email = teamDelete[1];
      try { email = decodeURIComponent(email); } catch { /* keep raw */ }
      email = email.trim().toLowerCase();
      user.teamMembers = user.teamMembers || [];
      const idx = user.teamMembers.findIndex((m) => m.email === email);
      if (idx < 0) return fail(res, 404, "Team member not found.");
      user.teamMembers.splice(idx, 1);
      const member = findUserByEmail(email);
      if (member && member.teamOf && member.teamOf.ownerId === user.id)
        member.teamOf = null;
      persist();
      return sendJson(res, 200, { ok: true, deleted: email,
        members: user.teamMembers, teamMembers: user.teamMembers });
    }

    // ----- custom domains (Business, own account) -----
    if (pathname === "/api/domains" && method === "GET") {
      if (!requireUser()) return;
      return sendJson(res, 200, { domains: Object.values(db.customDomains)
        .filter((d) => d.ownerId === user.id) });
    }
    if (pathname === "/api/domains" && method === "POST") {
      if (!requireUser()) return;
      requirePlan(user, "business", "Custom domains");
      if (rateLimited("domains:" + user.id, 20, 3600000))
        return fail(res, 429, "Too many domain requests. Try again later.");
      const body = await readBody(req);
      const domain = String(body.domain || "").trim().toLowerCase()
        .replace(/^https?:\/\//, "").replace(/\/.*$/, "");
      if (!/^(?=.{4,253}$)([a-z0-9-]+\.)+[a-z]{2,}$/.test(domain) ||
          domain === "sniplink.xyz" || domain.endsWith(".sniplink.xyz"))
        return fail(res, 400, "Enter a valid domain or subdomain you own, e.g. go.yourbrand.com.");
      const existing = db.customDomains[domain];
      if (existing && existing.ownerId !== user.id)
        return fail(res, 409, "That domain is already claimed by another account.");
      const rec = existing || { domain, ownerId: user.id, verified: false,
        token: crypto.randomBytes(16).toString("hex"), createdAt: now(), verifiedAt: null };
      db.customDomains[domain] = rec; persist();
      return sendJson(res, 201, { domain: rec,
        instructions: {
          txt: { name: `_sniplink.${domain}`, value: `sniplink-verify=${rec.token}` },
          cname: { name: domain, value: "sniplink.xyz" },
          note: "Add the TXT record to prove ownership, then verify. Point the domain at SnipLink with the CNAME; final activation on Cloudflare (custom hostname) may also be required before links resolve on it." } });
    }
    const domainMatch = pathname.match(/^\/api\/domains\/([a-z0-9.-]+)(\/verify)?$/i);
    if (domainMatch && (method === "POST" || method === "DELETE")) {
      if (!requireUser()) return;
      const domain = domainMatch[1].toLowerCase();
      const rec = db.customDomains[domain];
      if (!rec || rec.ownerId !== user.id) return fail(res, 404, "Domain not found.");
      if (method === "DELETE") {
        delete db.customDomains[domain]; persist();
        return sendJson(res, 200, { deleted: domain });
      }
      rec.verified = await verifyDomainTxt(domain, rec.token);
      rec.verifiedAt = rec.verified ? now() : null;
      persist();
      return sendJson(res, 200, { domain: rec,
        message: rec.verified ? "Domain verified ✓"
          : "TXT record not found yet. DNS can take a while to propagate — try again shortly." });
    }
    // ----- link-in-bio settings (Pro, own account) -----
    if (pathname === "/api/bio" && method === "GET") {
      if (!requireUser()) return;
      return sendJson(res, 200, { username: user.username || null,
        bioTitle: user.bioTitle || null, bioText: user.bioText || null,
        bioLinks: user.bioLinks || [],
        bioUrl: user.username ? `${originOf(req)}/bio/${user.username}` : null });
    }
    if (pathname === "/api/bio" && method === "POST") {
      if (!requireUser()) return;
      requirePlan(user, "pro", "Link-in-bio page");
      const body = await readBody(req);
      const username = String(body.username || "").trim().toLowerCase();
      if (!/^[a-z0-9][a-z0-9_-]{2,29}$/.test(username) || RESERVED.has(username))
        return fail(res, 400, "Username must be 3–30 characters: letters, numbers, hyphens, underscores.");
      if (Object.values(db.users).some((u) => u.username === username && u.id !== user.id))
        return fail(res, 409, "That username is taken.");
      user.username = username;
      user.bioTitle = body.bioTitle ? String(body.bioTitle).slice(0, 80) : null;
      user.bioText = body.bioText ? String(body.bioText).slice(0, 280) : null;
      const wanted = Array.isArray(body.bioLinks) ? body.bioLinks.slice(0, 30) : [];
      user.bioLinks = wanted.map((a) => String(a).toLowerCase())
        .filter((a) => db.links[a] && db.links[a].ownerId === user.id);
      persist();
      return sendJson(res, 200, { username,
        bioUrl: `${originOf(req)}/bio/${username}`, bioLinks: user.bioLinks });
    }

    const myLink = pathname.match(/^\/api\/my\/links\/([a-z0-9_-]+)(\/stats)?$/i);
    if (myLink) {
      if (!requireUser()) return;
      const link = db.links[myLink[1].toLowerCase()];
      const access = link ? linkAccess(user, link) : null;
      if (!link || !access.canView) return fail(res, 404, "Link not found.");
      if (myLink[2] && method === "GET") {
        const full = planRank(gateUserFor(user, access.owner)) >= PLAN_RANK.pro;
        return sendJson(res, 200, summarise(link, full));
      }
      if (method === "DELETE") {
        if (!access.canManage)
          return fail(res, 403, "Team members can view but not delete this link.");
        delete db.links[link.alias]; persist();
        return sendJson(res, 200, { deleted: link.alias });
      }
      if (method === "PATCH") {
        if (!access.canManage)
          return fail(res, 403, "Team members can view but not edit this link.");
        const gate = gateUserFor(user, access.owner);
        requirePlan(gate, "pro", "Link editing");
        const body = await readBody(req);
        await applyLinkEdit(link, body, user, gate);
        persist();
        return sendJson(res, 200, { link: publicLink(req, link) });
      }
    }

    // ----- QR codes (standard free; customisation Pro owner) -----
    const qrMatch = pathname.match(/^\/api\/qr\/([a-z0-9_-]+)$/i);
    if (qrMatch && method === "GET") {
      if (user && user.banned)
        return fail(res, 403, "This account has been banned.");
      const link = db.links[qrMatch[1].toLowerCase()];
      const q0 = url.searchParams;
      const wantsCustom = ["color", "bgcolor", "size", "margin"]
        .some((k) => q0.has(k));
      if (wantsCustom) {
        if (!user) requirePlan(null, "pro", "QR code customisation");
        if (!link) return fail(res, 404, "Link not found.");
        const access = linkAccess(user, link);
        if (!access.canView && !access.isAdmin)
          requirePlan(null, "pro", "QR code customisation");
        requirePlan(gateUserFor(user, access.owner), "pro",
          "QR code customisation");
      }
      if (!link) return fail(res, 404, "Link not found.");
    const q = url.searchParams;
    const custom = ["color", "bgcolor", "size", "margin"]
      .some((k) => q.has(k));
    const hex = (v) => {
      const s = String(v || "").replace(/^#/, "");
      return /^[0-9a-fA-F]{3}([0-9a-fA-F]{3})?$/.test(s) ? s : null;
    };
    let size = "320x320";
    if (q.has("size")) {
      const raw = String(q.get("size"));
      const m = raw.match(/^(\d{2,4})(?:x(\d{2,4}))?$/);
      if (!m) return fail(res, 400, "Invalid QR size.");
      const w = Math.min(1024, Math.max(64, Number(m[1])));
      const h = Math.min(1024, Math.max(64, Number(m[2] || m[1])));
      size = `${w}x${h}`;
    }
    const params = new URLSearchParams({ size, data: publicLink(req, link).shortUrl });
    if (q.has("color")) {
      const c = hex(q.get("color"));
      if (!c) return fail(res, 400, "color must be a hex value like 1b4f72.");
      params.set("color", c);
    }
    if (q.has("bgcolor")) {
      const c = hex(q.get("bgcolor"));
      if (!c) return fail(res, 400, "bgcolor must be a hex value like ffffff.");
      params.set("bgcolor", c);
    }
    if (q.has("margin")) {
      const margin = Number(q.get("margin"));
      if (!Number.isInteger(margin) || margin < 0 || margin > 50)
        return fail(res, 400, "margin must be a whole number from 0 to 50.");
      params.set("margin", String(margin));
    }
      res.writeHead(302, { Location:
        "https://api.qrserver.com/v1/create-qr-code/?" + params.toString() });
      return res.end();
    }

    // ----- API keys (Business) -----
    if (pathname === "/api/api-keys" && method === "GET") {
      if (!requireUser()) return;
      return sendJson(res, 200, { keys: (user.apiKeys || [])
        .map((k) => ({ id: k.id, label: k.label, createdAt: k.createdAt })) });
    }
    if (pathname === "/api/api-keys" && method === "POST") {
      if (!requireUser()) return;
      requirePlan(user, "business", "API access");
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

    // ----- checkout (USD via Stripe) -----
    if (pathname === "/api/checkout" && method === "POST") {
      if (!requireUser()) return;
      const { tier, period } = parseCheckout(await readBody(req));
      const checkoutUrl = await stripeCheckout(req, user, tier, period);
      return sendJson(res, 200, { checkoutUrl, plan: tier, tier, period });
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
          activatePlan(buyer, s.metadata?.plan || "pro",
            s.metadata?.period, "stripe", s.id);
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
          activatePlan(buyer, d.metadata?.plan || "pro",
            d.metadata?.period, "paystack", d.reference);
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
          planCounts: users.reduce((c, u) => {
          c[normalizedPlan(u)]++; return c;
        }, { free: 0, pro: 0, business: 0, enterprise: 0 }),
        premiumUsers: users.filter((u) => planRank(u) >= PLAN_RANK.pro).length,
        paidUsers: users.filter((u) => planRank(u) >= PLAN_RANK.pro).length,
          bannedUsers: users.filter((u) => u.banned).length,
          links: links.length,
          bannedLinks: links.filter((l) => l.banned).length,
          totalClicks: links.reduce((s, l) => s + (l.clicks || 0), 0),
          revenue: db.payments.reduce((s, p) => s + (p.amount || 0), 0),
          payments: db.payments.slice(-20).reverse(),
        });
      }
      if (pathname === "/api/admin/abuse-reports" && method === "GET") {
        return sendJson(res, 200, { reports: [...db.abuseReports]
          .sort((a, b) => b.createdAt - a.createdAt) });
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
      const adminUser = pathname.match(/^\/api\/admin\/users\/([\w-]+)\/(ban|unban|grant-premium|revoke-premium|grant-plan)$/);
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
        if (adminUser[2] === "grant-plan") {
          const body = await readBody(req);
          const plan = String(body.plan || body.tier || "").toLowerCase();
          if (!(plan in PLAN_RANK))
            return fail(res, 400,
              "Plan must be free, pro, business or enterprise.");
          target.plan = plan;
          target.planExpiresAt = null;
        }
        if (adminUser[2] === "grant-premium") {
          target.plan = "business";
          target.planExpiresAt = null;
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
        await applyLinkEdit(link, body, user);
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
      const link = await createLink(user, body);
      return sendJson(res, 201, { alias: link.alias, url: link.url,
        geoRedirects: link.geoRedirects,
        shortUrl: `${originOf(req)}/${link.alias}` });
    }
    const legacyStats = pathname.match(/^\/api\/stats\/([a-z0-9_-]+)$/i);
    if (legacyStats && method === "GET") {
      if (!requireUser()) return;
      const link = db.links[legacyStats[1].toLowerCase()];
      const access = link ? linkAccess(user, link) : null;
      if (!link || !access.canView) return fail(res, 404, "Link not found.");
      return sendJson(res, 200, summarise(link,
        planRank(gateUserFor(user, access.owner)) >= PLAN_RANK.pro));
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
    const staticFiles = { "/": "index.html", "/index.html": "index.html", "/pricing": "index.html", "/features": "index.html", "/login": "index.html",
      "/signup": "index.html", "/forgot": "index.html", "/reset": "index.html",
      "/dashboard": "index.html", "/create": "index.html", "/tools": "index.html", "/settings": "index.html", "/admin": "index.html", "/checkout-success": "index.html",
      "/styles.css": "styles.css", "/app.js": "app.js", "/links.json": "links.json",
      "/privacy": "privacy.html", "/privacy.html": "privacy.html",
      "/terms": "terms.html", "/terms.html": "terms.html",
      "/refund": "refund.html", "/refund.html": "refund.html",
      "/report-abuse": "abuse.html", "/abuse.html": "abuse.html",
      "/logo.svg": "logo.svg", "/logo.png": "logo.png",
      "/favicon-32.png": "favicon-32.png", "/favicon.ico": "favicon.ico",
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
      if (link.activateAt && now() < link.activateAt) {
        res.writeHead(200, { "Content-Type": MIME[".html"],
          "Cache-Control": "no-store" });
        return res.end(schedulePage(link, true));
      }
      if (link.deactivateAt && now() > link.deactivateAt) {
        res.writeHead(410, { "Content-Type": MIME[".html"],
          "Cache-Control": "no-store" });
        return res.end(schedulePage(link, false));
      }
      if (link.expiresAt && now() > link.expiresAt)
        return sendJson(res, 410, { error: "This link has expired." });
      if (link.clickLimit && (link.clicks || 0) >= link.clickLimit)
        return sendJson(res, 410, { error: "This link has reached its click limit." });
      if (link.passwordHash) {
        res.writeHead(200, { "Content-Type": MIME[".html"] });
        return res.end(passwordPage(alias));
      }
      const host = String(req.headers.host || "").toLowerCase().split(":")[0];
      const isMainHost = host === "sniplink.xyz" || host === "localhost" ||
        host === "127.0.0.1" || host.endsWith(".workers.dev");
      if (!isMainHost) {
        const rec = db.customDomains[host];
        if (!rec || !rec.verified || link.customDomain !== host) {
          res.writeHead(404, { "Content-Type": MIME[".html"] });
          return res.end(fs.readFileSync(path.join(ROOT, "404.html")));
        }
      }
      const geo = await getGeo(req);
      const ua = req.headers["user-agent"] || "";
      const destination = resolveDestination(link, geo, ua);
      recordClick(req, url, link, geo, destination);
      persist();
      if (link.openInBrowser && isInAppBrowser(ua) &&
          url.searchParams.get("inapp") !== "1") {
        res.writeHead(200, { "Content-Type": MIME[".html"], "Cache-Control": "no-store" });
        return res.end(interstitialPage(destination.url));
      }
      res.writeHead(302, { Location: destination.url, "Cache-Control": "no-store" });
      return res.end();
    }
    const unlock = pathname.match(/^\/([a-z0-9_-]+)\/unlock$/i);
    if (unlock && method === "POST") {
      const target = db.links[unlock[1].toLowerCase()];
      if (!target || !target.passwordHash) return fail(res, 404, "Link not found.");
      if (target.activateAt && now() < target.activateAt)
        return fail(res, 403, "This link is scheduled and not active yet.");
      if (target.deactivateAt && now() > target.deactivateAt)
        return fail(res, 410, "This link is no longer active.");
      const body = await readBody(req);
      if (!verifyPassword(String(body.password || ""), target.passwordHash))
        return fail(res, 401, "Wrong password.");
      const geo = await getGeo(req);
      const destination = resolveDestination(target, geo, req.headers["user-agent"] || "");
      recordClick(req, url, target, geo, destination);
      persist();
      return sendJson(res, 200, { url: destination.url });
    }

    res.writeHead(404, { "Content-Type": MIME[".html"] });
    return res.end(fs.readFileSync(path.join(ROOT, "404.html")));
  } catch (err) {
    return sendJson(res, err.status || 400,
      { error: err.message || "Bad request",
        ...(err.code ? { code: err.code } : {}),
        ...(err.requiredPlan ? { requiredPlan: err.requiredPlan } : {}) });
  }
});

function passwordPage(alias) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Password required — SnipLink</title>
<style>body{font-family:system-ui,sans-serif;background:#dff2fa;color:#17303f;
display:grid;place-items:center;min-height:100vh;margin:0}
.card{background:#fff;padding:32px;border-radius:18px;max-width:360px;width:90%;
box-shadow:0 12px 32px rgba(27,79,114,.12);box-sizing:border-box}input{width:100%;padding:13px;font-size:16px;min-height:48px;
border:1.5px solid #dce8ee;border-radius:10px;box-sizing:border-box}
button{width:100%;padding:14px;min-height:50px;font-size:16px;margin-top:14px;background:#1b4f72;color:#fff;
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
  const daily = setInterval(() => runScheduledChecks().catch(() => {}), 86400000);
  if (daily.unref) daily.unref();
  server.listen(PORT, () =>
    console.log(`SnipLink running on http://localhost:${PORT}`));
}
module.exports = server;
module.exports.runScheduledChecks = runScheduledChecks;
