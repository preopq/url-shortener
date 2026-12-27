/**
 * SnipLink — Cloudflare Workers + D1 port of server.js.
 * Same API routes / response shapes as the Node version (app.js unchanged).
 * Static files are served from the ASSETS binding (see build-public.sh).
 * Entities are stored as JSON in D1 `data` columns (see schema.sql).
 *
 * Env vars / secrets:
 *   ADMIN_EMAIL, BASE_URL, IP_SALT, FREE_LINK_LIMIT,
 *   PRO_LINK_LIMIT, (plan prices are fixed in cfg: Pro $7/$70, Business $19/$190)
 *   GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET,
 *   STRIPE_SECRET_KEY, STRIPE_WEBHOOK_SECRET, PAYSTACK_SECRET_KEY,
 *   RESEND_API_KEY, MAIL_FROM, GEO_LOOKUP, ALLOW_DEV_RESET_LINK
 */
const MAX_EVENTS = 1000;
const SESSION_DAYS = 30;
const PBKDF2_ITERATIONS = 100000;
const RESERVED = new Set(["index", "404", "links", "app", "styles", "api",
  "admin", "health", "login", "signup", "pricing", "dashboard", "create", "tools", "settings", "favicon.ico",
  "privacy", "terms", "blog", "features", "forgot", "reset", "refund",
  "report-abuse", "bio", "checkout-success"]);
const SPA_PATHS = new Set(["/", "/pricing", "/features", "/login", "/signup",
  "/forgot", "/reset", "/dashboard", "/create", "/tools", "/settings", "/admin", "/checkout-success"]);
const EVENT_RETENTION_MS = 365 * 86400000; // click events kept max 12 months

const now = () => Date.now();
const id = () => crypto.randomUUID();
const enc = new TextEncoder();
const toHex = (buf) => [...new Uint8Array(buf)]
  .map((b) => b.toString(16).padStart(2, "0")).join("");
const fromHex = (hex) => new Uint8Array(
  (hex.match(/.{1,2}/g) || []).map((h) => parseInt(h, 16)));
function randomHex(bytes) {
  const a = new Uint8Array(bytes); crypto.getRandomValues(a); return toHex(a);
}
async function sha256(s) {
  return toHex(await crypto.subtle.digest("SHA-256", enc.encode(String(s))));
}
function timingSafeEqualStr(a, b) {
  const x = enc.encode(String(a)), y = enc.encode(String(b));
  let diff = x.length ^ y.length;
  for (let i = 0; i < Math.max(x.length, y.length); i++)
    diff |= (x[i] || 0) ^ (y[i] || 0);
  return diff === 0;
}
async function hashPassword(password) {
  const salt = randomHex(16);
  const key = await crypto.subtle.importKey("raw", enc.encode(String(password)),
    "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", hash: "SHA-256", salt: fromHex(salt),
      iterations: PBKDF2_ITERATIONS }, key, 256);
  return `pbkdf2$${PBKDF2_ITERATIONS}$${salt}$${toHex(bits)}`;
}
async function verifyPassword(password, stored) {
  if (!stored || !stored.startsWith("pbkdf2$")) return false;
  const [, iter, salt, hash] = stored.split("$");
  const key = await crypto.subtle.importKey("raw", enc.encode(String(password)),
    "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", hash: "SHA-256", salt: fromHex(salt),
      iterations: Number(iter) || PBKDF2_ITERATIONS }, key, 256);
  return timingSafeEqualStr(toHex(bits), hash);
}
async function hmacHex(algo, secret, message) {
  const key = await crypto.subtle.importKey("raw", enc.encode(secret),
    { name: "HMAC", hash: algo }, false, ["sign"]);
  const data = typeof message === "string" ? enc.encode(message) : message;
  return toHex(await crypto.subtle.sign("HMAC", key, data));
}

// ---------- config ----------
function cfg(env) {
  return {
    adminEmail: (env.ADMIN_EMAIL || "").toLowerCase(),
    baseUrl: (env.BASE_URL || "").replace(/\/$/, ""),
    ipSalt: env.IP_SALT || "sniplink",
    freeLimit: Number(env.FREE_LINK_LIMIT) || 25,
    proLimit: Number(env.PRO_LINK_LIMIT) || 500,
    prices: {
      pro: { monthly: { usd: 7, days: 30 }, yearly: { usd: 70, days: 365 } },
      business: { monthly: { usd: 19, days: 30 },
                  yearly: { usd: 190, days: 365 } },
    },
  };
}

// ---------- D1 store (JSON in `data` columns) ----------
// D1 read replicas are eventually consistent: a session/user row just
// written to the primary may be missing on a lagging replica, which made
// /api/me intermittently return logged-out right after sign-in/reload.
// Pin every query to the primary via the D1 Sessions API.
const dbPrimary = (env) =>
  (env.DB && typeof env.DB.withSession === "function")
    ? env.DB.withSession("first-primary") : env.DB;

const parseRow = (row) => (row ? JSON.parse(row.data) : null);
async function getUserById(env, userId) {
  if (!userId) return null;
  return parseRow(await dbPrimary(env).prepare(
    "SELECT data FROM users WHERE id = ?").bind(userId).first());
}
async function getUserByEmail(env, email) {
  const e = String(email || "").trim().toLowerCase();
  return parseRow(await dbPrimary(env).prepare(
    "SELECT data FROM users WHERE email = ?").bind(e).first());
}
async function allUsers(env) {
  const { results } = await dbPrimary(env).prepare("SELECT data FROM users").all();
  return results.map(parseRow);
}
async function saveUser(env, user) {
  await dbPrimary(env).prepare("INSERT OR REPLACE INTO users (id, email, data) VALUES (?, ?, ?)")
    .bind(user.id, user.email, JSON.stringify(user)).run();
}
async function getLink(env, alias) {
  return parseRow(await dbPrimary(env).prepare(
    "SELECT data FROM links WHERE alias = ?").bind(alias).first());
}
async function allLinks(env) {
  const { results } = await dbPrimary(env).prepare("SELECT data FROM links").all();
  return results.map(parseRow);
}
async function saveLink(env, link) {
  await dbPrimary(env).prepare(
    "INSERT OR REPLACE INTO links (alias, owner_id, data) VALUES (?, ?, ?)")
    .bind(link.alias, link.ownerId || null, JSON.stringify(link)).run();
}
async function deleteLink(env, alias) {
  await dbPrimary(env).prepare("DELETE FROM links WHERE alias = ?").bind(alias).run();
}
async function ensureExtraTables(env) {
  await dbPrimary(env).prepare(`CREATE TABLE IF NOT EXISTS abuse_reports (
    id TEXT PRIMARY KEY, data TEXT NOT NULL, created_at INTEGER NOT NULL)`).run();
  await dbPrimary(env).prepare(`CREATE TABLE IF NOT EXISTS custom_domains (
    domain TEXT PRIMARY KEY, owner_id TEXT, data TEXT NOT NULL)`).run();
}
async function allAbuseReports(env) {
  await ensureExtraTables(env);
  const { results } = await dbPrimary(env).prepare("SELECT data FROM abuse_reports").all();
  return results.map(parseRow).sort((a, b) => b.createdAt - a.createdAt);
}
async function saveAbuseReport(env, report) {
  await ensureExtraTables(env);
  await dbPrimary(env).prepare("INSERT OR REPLACE INTO abuse_reports (id, data, created_at) VALUES (?, ?, ?)")
    .bind(report.id, JSON.stringify(report), report.createdAt).run();
}
async function allCustomDomains(env) {
  await ensureExtraTables(env);
  const { results } = await dbPrimary(env).prepare("SELECT data FROM custom_domains").all();
  return results.map(parseRow);
}
async function getCustomDomain(env, domain) {
  await ensureExtraTables(env);
  return parseRow(await dbPrimary(env).prepare(
    "SELECT data FROM custom_domains WHERE domain = ?")
    .bind(String(domain || "").toLowerCase()).first());
}
async function saveCustomDomain(env, rec) {
  await ensureExtraTables(env);
  await dbPrimary(env).prepare("INSERT OR REPLACE INTO custom_domains (domain, owner_id, data) VALUES (?, ?, ?)")
    .bind(rec.domain, rec.ownerId, JSON.stringify(rec)).run();
}
async function deleteCustomDomain(env, domain) {
  await ensureExtraTables(env);
  await dbPrimary(env).prepare("DELETE FROM custom_domains WHERE domain = ?")
    .bind(String(domain || "").toLowerCase()).run();
}
async function allPayments(env) {
  const { results } = await dbPrimary(env).prepare("SELECT data FROM payments").all();
  return results.map(parseRow).sort((a, b) => a.at - b.at);
}

// ---------- response helpers ----------
function json(status, body, extraHeaders) {
  return new Response(JSON.stringify(body), { status,
    headers: { "Content-Type": "application/json",
      "X-Content-Type-Options": "nosniff", ...(extraHeaders || {}) } });
}
const fail = (status, error) => json(status, { error });
function redirect(location, cookie) {
  const headers = new Headers({ Location: location, "Cache-Control": "no-store" });
  if (cookie) headers.append("Set-Cookie", cookie);
  return new Response(null, { status: 302, headers });
}

// ---------- validation / misc ----------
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
const validEmail = (email) =>
  /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(String(email || "").trim());
async function randomAlias(env) {
  const chars = "abcdefghjkmnpqrstuvwxyz23456789";
  for (;;) {
    let alias = "";
    const bytes = new Uint8Array(6); crypto.getRandomValues(bytes);
    for (const b of bytes) alias += chars[b % chars.length];
    if (!(await getLink(env, alias))) return alias;
  }
}
function parseCookies(request) {
  const out = {};
  for (const part of String(request.headers.get("cookie") || "").split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k) { try { out[k] = decodeURIComponent(v.join("=")); } catch { out[k] = v.join("="); } }
  }
  return out;
}
function sessionCookie(url, token, maxAgeDays) {
  const secure = url.protocol === "https:" ? "; Secure" : "";
  return `sniplink_session=${token}; HttpOnly; Path=/; SameSite=Lax; Max-Age=${Math.max(0, Math.floor(maxAgeDays * 86400))}${secure}`;
}
async function createSession(env, url, userId) {
  const token = randomHex(32);
  await dbPrimary(env).prepare(
    "INSERT OR REPLACE INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)")
    .bind(await sha256(token), userId, now() + SESSION_DAYS * 86400000).run();
  return { token, cookie: sessionCookie(url, token, SESSION_DAYS) };
}
async function lookupSession(env, token) {
  if (!/^[a-f0-9]{64}$/i.test(String(token || ""))) return null;
  const session = await dbPrimary(env).prepare(
    "SELECT user_id, expires_at FROM sessions WHERE token_hash = ?")
    .bind(await sha256(token)).first();
  if (!session || session.expires_at < now()) return null;
  const user = await getUserById(env, session.user_id);
  return user ? { user, expiresAt: session.expires_at } : null;
}
// Bearer-token fallback: iOS Safari may drop the session cookie, so the
// app also stores the session token and sends it as Authorization: Bearer.
// Same 64-hex token, hashed at rest; cookie auth keeps working as before.
function bearerToken(request) {
  const m = /^Bearer\s+(.+)$/i.exec(request.headers.get("authorization") || "");
  return m ? m[1].trim() : "";
}
function sessionTokens(request) {
  return [...new Set([bearerToken(request),
    parseCookies(request).sniplink_session || ""].filter(Boolean))];
}
async function currentUser(env, request) {
  const apiKey = request.headers.get("x-api-key");
  if (apiKey) {
    const keyHash = await sha256(apiKey);
    for (const user of await allUsers(env))
      if ((user.apiKeys || []).some((k) => k.hash === keyHash)) return user;
    return null;
  }
  for (const token of sessionTokens(request)) {
    const found = await lookupSession(env, token);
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

// ---------- teams / workspaces ----------
async function workspaceOwner(env, user) {
  if (!user || !user.teamOf || !user.teamOf.ownerId ||
      user.teamOf.ownerId === user.id) return null;
  return getUserById(env, user.teamOf.ownerId);
}
async function claimTeamInvites(env, user) {
  if (!user) return user;
  const matches = [];
  for (const owner of await allUsers(env)) {
    if (owner.id === user.id) continue;
    for (const m of owner.teamMembers || [])
      if (m.email === user.email) matches.push({ owner, member: m });
  }
  if (!matches.length) return user;
  matches.sort((a, b) => (b.member.invitedAt || 0) - (a.member.invitedAt || 0));
  const { owner, member } = matches[0];
  let ownerDirty = false;
  if (member.status !== "active" || member.userId !== user.id) {
    member.status = "active"; member.userId = user.id; ownerDirty = true;
  }
  if (ownerDirty) await saveUser(env, owner);
  if (!user.teamOf || user.teamOf.ownerId !== owner.id ||
      user.teamOf.role !== member.role) {
    user.teamOf = { ownerId: owner.id, role: member.role };
    await saveUser(env, user);
  }
  return user;
}
async function linkAccess(env, user, link) {
  const owner = link && link.ownerId
    ? await getUserById(env, link.ownerId) : null;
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

const buckets = new Map();
function rateLimited(key, limit, windowMs) {
  const t = now();
  const recent = (buckets.get(key) || []).filter((x) => t - x < windowMs);
  recent.push(t); buckets.set(key, recent);
  return recent.length > limit;
}
function clientIp(request) {
  return request.headers.get("cf-connecting-ip") ||
    String(request.headers.get("x-forwarded-for") || "").split(",")[0].trim() || "";
}
async function readBody(request) {
  const text = await request.text();
  if (text.length > 262144) throw new Error("Body too large");
  if (!text) return {};
  try { return JSON.parse(text); } catch { throw new Error("Invalid JSON"); }
}
const originOf = (env, url) => cfg(env).baseUrl || url.origin;

// ---------- geo + analytics ----------
function getGeo(request) {
  const cf = request.cf || {};
  const h = (n) => request.headers.get(n);
  const pick = (cfVal, ...names) => {
    if (cfVal != null && cfVal !== "") return cfVal;
    for (const name of names) if (h(name)) {
      try { return decodeURIComponent(h(name)); } catch { return h(name); }
    }
    return null;
  };
  return {
    country: pick(cf.country, "cf-ipcountry", "x-vercel-ip-country", "x-country-code", "x-geo-country"),
    region: pick(cf.region || cf.regionCode, "cf-region", "cf-region-code", "x-vercel-ip-country-region", "x-geo-region"),
    city: pick(cf.city, "cf-ipcity", "x-vercel-ip-city", "x-geo-city"),
    latitude: pick(cf.latitude, "cf-iplatitude", "x-vercel-ip-latitude"),
    longitude: pick(cf.longitude, "cf-iplongitude", "x-vercel-ip-longitude"),
    continent: pick(cf.continent, "cf-ipcontinent", "x-vercel-ip-continent", "x-geo-continent"),
  };
}
const geoCache = new Map();
async function lookupGeo(env, ip) {
  if (env.GEO_LOOKUP !== "1" || !ip ||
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
      continent: data.continent_code || null } : {};
    geoCache.set(ip, geo); return geo;
  } catch { return {}; }
}
async function resolveGeo(env, request) {
  let geo = getGeo(request);
  if (!geo.country) geo = { ...geo, ...(await lookupGeo(env, clientIp(request))) };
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
    const toB = (crypto.getRandomValues(new Uint32Array(1))[0] % 100) < weight;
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

async function recordClick(env, request, url, link, geo, destination) {
  link.lastClickAt = now();
  const referrer = String(request.headers.get("referer") ||
    request.headers.get("referrer") || "").slice(0, 500);
  let referrerHost = "Direct";
  try { if (referrer) referrerHost = new URL(referrer).hostname; } catch { /* Direct */ }
  const ip = clientIp(request);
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
    ...parseUserAgent(request.headers.get("user-agent")),
    language: String(request.headers.get("accept-language") || "").split(",")[0] || null,
    visitor: ip ? (await sha256(cfg(env).ipSalt + ip)).slice(0, 16) : null,
  };
  ensureAgg(link); // backfill from stored events before counting this click
  link.clicks = (link.clicks || 0) + 1;
  aggAdd(link.agg, event);
  link.events.push(event);
  const cutoff = now() - EVENT_RETENTION_MS;
  link.events = link.events.filter((e) => new Date(e.at).getTime() >= cutoff);
  if (link.events.length > MAX_EVENTS)
    link.events.splice(0, link.events.length - MAX_EVENTS);
  await saveLink(env, link);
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
function publicLink(env, url, link) {
  const origin = link.customDomain ? `https://${link.customDomain}` : originOf(env, url);
  return { alias: link.alias, url: link.url, title: link.title || null,
    tags: link.tags || [], shortUrl: `${origin}/${link.alias}`,
    customDomain: link.customDomain || null,
    deviceRedirects: link.deviceRedirects || {},
    abVariantUrl: link.abVariantUrl || null,
    abWeight: link.abWeight ?? null,
    openInBrowser: !!link.openInBrowser,
    health: link.health || null,
    clicks: link.clicks || 0, createdAt: link.createdAt,
    ownerId: link.ownerId || null, createdBy: link.createdBy || null,
    activateAt: link.activateAt || null,
    deactivateAt: link.deactivateAt || null,
    expiresAt: link.expiresAt || null, clickLimit: link.clickLimit || null,
    hasPassword: !!link.passwordHash, banned: !!link.banned,
    geoRedirects: link.geoRedirects || [],
    qrUrl: `${originOf(env, url)}/api/qr/${link.alias}` };
}

// ---------- email ----------
async function sendEmail(env, to, subject, html) {
  if (!env.RESEND_API_KEY) {
    console.log(`[email not configured] To: ${to} Subject: ${subject}`);
    return false;
  }
  const res = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { Authorization: `Bearer ${env.RESEND_API_KEY}`,
      "Content-Type": "application/json" },
    body: JSON.stringify({ from: env.MAIL_FROM || "SnipLink <onboarding@resend.dev>",
      to, subject, html }),
  });
  return res.ok;
}

// ---------- account security: TOTP 2FA + suspicious-login alerts ----------
const BASE32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
function base32Encode(bytes) {
  let bits = 0, val = 0, out = "";
  for (const b of bytes) { val = (val << 8) | b; bits += 8;
    while (bits >= 5) { out += BASE32[(val >>> (bits - 5)) & 31]; bits -= 5; } }
  if (bits > 0) out += BASE32[(val << (5 - bits)) & 31];
  return out;
}
function base32Decode(s) {
  const clean = String(s || "").toUpperCase().replace(/[^A-Z2-7]/g, "");
  let bits = 0, val = 0; const out = [];
  for (const ch of clean) { val = (val << 5) | BASE32.indexOf(ch); bits += 5;
    if (bits >= 8) { out.push((val >>> (bits - 8)) & 255); bits -= 8; } }
  return new Uint8Array(out);
}
async function totpCode(secret, counter) {
  const key = await crypto.subtle.importKey("raw", base32Decode(secret),
    { name: "HMAC", hash: "SHA-1" }, false, ["sign"]);
  const msg = new DataView(new ArrayBuffer(8));
  msg.setBigUint64(0, BigInt(counter));
  const digest = new Uint8Array(
    await crypto.subtle.sign("HMAC", key, msg.buffer));
  const offset = digest[digest.length - 1] & 15;
  const binary = ((digest[offset] & 127) << 24) |
    ((digest[offset + 1] & 255) << 16) | ((digest[offset + 2] & 255) << 8) |
    (digest[offset + 3] & 255);
  return String(binary % 1000000).padStart(6, "0");
}
async function verifyTotp(secret, code) {
  const clean = String(code || "").replace(/\s/g, "");
  if (!secret || !/^\d{6}$/.test(clean)) return false;
  const counter = Math.floor(now() / 30000);
  for (const drift of [-1, 0, 1])
    if (timingSafeEqualStr(await totpCode(secret, counter + drift), clean))
      return true;
  return false;
}
const backupCodeHash = (user, code) => sha256(user.id + ":" +
  String(code).toUpperCase().replace(/[^A-Z0-9]/g, ""));
async function makeBackupCodes(user) {
  const chars = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
  const codes = [];
  user.backupCodes = [];
  for (let i = 0; i < 8; i++) {
    const bytes = new Uint8Array(8); crypto.getRandomValues(bytes);
    let raw = "";
    for (const b of bytes) raw += chars[b % chars.length];
    const code = raw.slice(0, 4) + "-" + raw.slice(4);
    codes.push(code);
    user.backupCodes.push({ hash: await backupCodeHash(user, code),
      usedAt: null });
  }
  return codes;
}
async function consumeBackupCode(user, code) {
  const hash = await backupCodeHash(user, code);
  const entry = (user.backupCodes || []).find((c) => !c.usedAt &&
    timingSafeEqualStr(c.hash, hash));
  if (!entry) return false;
  entry.usedAt = now();
  return true;
}
async function verifySecondFactor(user, code) {
  return (await verifyTotp(user.totpSecret, code)) ||
    consumeBackupCode(user, code);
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
async function ensureTwoFactorTable(env) {
  await dbPrimary(env).prepare(`CREATE TABLE IF NOT EXISTS two_factor_challenges (
    token_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL,
    data TEXT NOT NULL, expires_at INTEGER NOT NULL)`).run();
}
async function createTwoFactorChallenge(env, user, method) {
  await ensureTwoFactorTable(env);
  const token = randomHex(32);
  const data = { userId: user.id, method, attempts: 0, createdAt: now() };
  await dbPrimary(env).prepare("INSERT OR REPLACE INTO two_factor_challenges (token_hash, user_id, data, expires_at) VALUES (?, ?, ?, ?)")
    .bind(await sha256(token), user.id, JSON.stringify(data),
      now() + 5 * 60000).run();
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
async function sendSecurityAlert(env, user, subject, heading, lines, origin) {
  try {
    await sendEmail(env, user.email, subject,
      `<div style="font-family:system-ui,sans-serif;max-width:520px;margin:auto">` +
      `<h2>${escapeHtml(heading)}</h2>` +
      `<p>Hi ${escapeHtml(user.name || "there")},</p>` +
      lines.map((l) => `<p>${l}</p>`).join("") +
      `<p>Time: ${new Date().toUTCString()}</p>` +
      `<p>If this was you, no action is needed. If it wasn't, ` +
      `<a href="${origin}/forgot">reset your password</a> now, turn on ` +
      `two-factor authentication in your dashboard account security section, ` +
      `and contact <a href="mailto:support@sniplink.xyz">support@sniplink.xyz</a>.</p>` +
      `<p>— SnipLink security</p></div>`);
  } catch { /* fail open */ }
}
// Record a successful login context; email on new country / device-browser
// combo (never on the first recorded login). Raw IPs are never stored.
async function recordLogin(env, request, url, user, method) {
  try {
    const geo = await resolveGeo(env, request);
    const ua = parseUserAgent(request.headers.get("user-agent"));
    const ip = clientIp(request);
    const ctx = { country: geo.country || null, city: geo.city || null,
      region: geo.region || null, ...ua };
    const known = user.knownLogins || [];
    const isFirst = known.length === 0 && !user.lastLogin;
    const knownCountries = known.map((k) => k.country).filter(Boolean);
    const newCountry = !!ctx.country && knownCountries.length > 0 &&
      !knownCountries.includes(ctx.country);
    const newDevice = known.length > 0 && !known.some((k) =>
      k.device === ctx.device && k.browser === ctx.browser && k.os === ctx.os);
    const fingerprint = (await sha256([ctx.country, ctx.device, ctx.browser,
      ctx.os].join("|"))).slice(0, 32);
    const ipHash = ip ? (await sha256(cfg(env).ipSalt + ip)).slice(0, 32) : null;
    const existing = known.find((k) => k.fingerprint === fingerprint);
    if (existing) { existing.lastSeen = now(); existing.city = ctx.city;
      existing.region = ctx.region; existing.count = (existing.count || 1) + 1;
      existing.ipHash = ipHash; }
    else known.unshift({ fingerprint, ...ctx, firstSeen: now(),
      lastSeen: now(), count: 1, ipHash });
    known.sort((a, b) => b.lastSeen - a.lastSeen);
    user.knownLogins = known.slice(0, 20);
    user.lastLogin = { at: now(), ...ctx, method };
    if (!isFirst && (newCountry || newDevice)) {
      const where = [ctx.city, ctx.region, ctx.country].filter(Boolean)
        .join(", ") || "Unknown location";
      await sendSecurityAlert(env, user, "New sign-in to SnipLink",
        "New sign-in to your SnipLink account",
        [`We noticed a sign-in from a ${newCountry ? "new country" : "new device or browser"}.`,
         `Location: <strong>${escapeHtml(where)}</strong><br>` +
         `Device: <strong>${escapeHtml(ctx.device)} · ${escapeHtml(ctx.browser)} on ${escapeHtml(ctx.os)}</strong><br>` +
         `IP address: <strong>${escapeHtml(maskIp(ip))}</strong><br>` +
         `Sign-in method: <strong>${escapeHtml(method)}</strong>`],
        originOf(env, url));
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
async function activatePlan(env, user, tier, period, provider, reference) {
  ({ tier, period } = normaliseTierPeriod(tier, period));
  const price = cfg(env).prices[tier][period];
  const start = Math.max(now(), user.planExpiresAt || 0);
  user.plan = tier;
  user.planExpiresAt = start + price.days * 86400000;
  const payment = { id: id(), userId: user.id, email: user.email,
    plan: tier, tier, period, provider, reference, at: now(),
    amount: price.usd, currency: "USD" };
  await saveUser(env, user);
  await dbPrimary(env).prepare(
    "INSERT OR REPLACE INTO payments (id, data, created_at) VALUES (?, ?, ?)")
    .bind(payment.id, JSON.stringify(payment), payment.at).run();
  return payment;
}
// Legacy alias: activatePremium(env, user, "monthly"|"yearly", provider, ref)
const activatePremium = (env, user, plan, provider, reference) =>
  activatePlan(env, user, plan, null, provider, reference);
async function alreadyPaid(env, reference) {
  return (await allPayments(env)).some((p) => p.reference === reference);
}
async function stripeCheckout(env, url, user, tier, period) {
  if (!env.STRIPE_SECRET_KEY)
    throw new Error("Stripe is not configured. Set STRIPE_SECRET_KEY.");
  const price = cfg(env).prices[tier][period];
  const form = new URLSearchParams({
    mode: "payment",
    success_url: `${originOf(env, url)}/checkout-success?provider=stripe&session_id={CHECKOUT_SESSION_ID}`,
    cancel_url: `${originOf(env, url)}/pricing`,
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
    headers: { Authorization: `Bearer ${env.STRIPE_SECRET_KEY}`,
      "Content-Type": "application/x-www-form-urlencoded" },
    body: form,
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error?.message || "Stripe checkout failed.");
  return data.url;
}
async function stripeVerify(env, sessionId) {
  const res = await fetch(
    `https://api.stripe.com/v1/checkout/sessions/${encodeURIComponent(sessionId)}`,
    { headers: { Authorization: `Bearer ${env.STRIPE_SECRET_KEY}` } });
  const data = await res.json();
  if (!res.ok || data.payment_status !== "paid") return false;
  const user = await getUserById(env, data.metadata?.userId);
  if (!user) return false;
  if (!(await alreadyPaid(env, data.id)))
    await activatePlan(env, user, data.metadata?.plan || "pro",
      data.metadata?.period, "stripe", data.id);
  return true;
}
// Paystack is dormant: no NGN pricing is offered. Verify/webhook below stay
// so any legacy Paystack payment still activates its tier.
async function paystackCheckout() {
  throw new Error(
    "Checkout is in USD via Stripe. Paystack checkout is not enabled.");
}
async function paystackVerify(env, reference) {
  const res = await fetch(
    `https://api.paystack.co/transaction/verify/${encodeURIComponent(reference)}`,
    { headers: { Authorization: `Bearer ${env.PAYSTACK_SECRET_KEY}` } });
  const data = await res.json();
  if (!res.ok || data.data?.status !== "success") return false;
  const user = await getUserById(env, data.data.metadata?.userId);
  if (!user) return false;
  if (!(await alreadyPaid(env, reference)))
    await activatePlan(env, user, data.data.metadata?.plan || "pro",
      data.data.metadata?.period, "paystack", reference);
  return true;
}

// ---------- link creation with plan gates ----------
// Pro: custom alias, password/expiry/click limit, title/tags, A/B,
// open-in-browser. Business: geo/device targeting, custom domains,
// link scheduling. Team members create under the workspace owner, using
// the owner's plan, limits and gates.
async function createLink(env, user, body) {
  const target = validUrl(body.url);
  await checkDestinationSafety(env, target);
  const owner = user ? (await workspaceOwner(env, user)) || user : null;
  let alias = String(body.alias || "").trim().toLowerCase();
  if (alias) {
    requirePlan(owner, "pro", "Custom aliases");
    if (!/^[a-z0-9][a-z0-9_-]{1,39}$/.test(alias))
      throw new Error("Alias must be 2–40 characters: letters, numbers, hyphens, underscores.");
    if (RESERVED.has(alias)) throw new Error("That alias is reserved.");
    if (await getLink(env, alias)) {
      const err = new Error("Alias already taken."); err.status = 409; throw err;
    }
  } else alias = await randomAlias(env);

  const geoRedirects = normaliseGeoRedirects(body.geoRedirects ?? body.geo);
  if (geoRedirects.length) requirePlan(owner, "business", "Geo redirects");
  for (const g of geoRedirects) await checkDestinationSafety(env, g.url);
  const deviceRedirects = normaliseDeviceRedirects(body.deviceRedirects);
  if (Object.keys(deviceRedirects).length)
    requirePlan(owner, "business", "Device redirects");
  for (const u of Object.values(deviceRedirects)) await checkDestinationSafety(env, u);
  let abVariantUrl = null, abWeight = null;
  if (body.abVariantUrl) {
    requirePlan(owner, "pro", "A/B link rotation");
    abVariantUrl = validUrl(body.abVariantUrl);
    await checkDestinationSafety(env, abVariantUrl);
    abWeight = Math.min(100, Math.max(0, Number(body.abWeight ?? 50) || 0));
  }
  let customDomain = null;
  if (body.customDomain) {
    requirePlan(owner, "business", "Custom domains");
    customDomain = String(body.customDomain).trim().toLowerCase();
    const rec = await getCustomDomain(env, customDomain);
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
    const limit = plan === "free" ? cfg(env).freeLimit
      : plan === "pro" ? cfg(env).proLimit : null;
    if (limit !== null) {
      const monthStart = new Date();
      monthStart.setDate(1); monthStart.setHours(0, 0, 0, 0);
      const mine = (await allLinks(env)).filter((l) =>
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
    passwordHash: body.password ? await hashPassword(String(body.password)) : null,
    banned: false,
  };
  await saveLink(env, link);
  return link;
}
async function applyLinkEdit(env, link, body, user, gateUser) {
  const gate = gateUser || user;
  if (body.url) { link.url = validUrl(body.url); await checkDestinationSafety(env, link.url); }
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
    for (const g of link.geoRedirects) await checkDestinationSafety(env, g.url);
  }
  if (body.deviceRedirects !== undefined) {
    const rules = normaliseDeviceRedirects(body.deviceRedirects);
    if (Object.keys(rules).length)
      requirePlan(gate, "business", "Device redirects");
    link.deviceRedirects = rules;
    for (const u of Object.values(link.deviceRedirects)) await checkDestinationSafety(env, u);
  }
  if (body.abVariantUrl !== undefined) {
    if (body.abVariantUrl) requirePlan(gate, "pro", "A/B link rotation");
    link.abVariantUrl = body.abVariantUrl ? validUrl(body.abVariantUrl) : null;
    if (link.abVariantUrl) await checkDestinationSafety(env, link.abVariantUrl);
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
      const rec = await getCustomDomain(env, domain);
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
    link.passwordHash = body.password ? await hashPassword(String(body.password)) : null;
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

// ---------- static assets ----------
async function assetFetch(env, request, url, assetPath) {
  if (!env.ASSETS) return null;
  const assetUrl = new URL(url);
  assetUrl.pathname = assetPath;
  assetUrl.search = "";
  const res = await env.ASSETS.fetch(new Request(assetUrl, {
    method: request.method === "HEAD" ? "HEAD" : "GET",
    headers: request.headers,
  }));
  return res.status === 200 ? res : null;
}
const STATIC_MAP = { "/": "/index.html", "/index.html": "/index.html",
  "/styles.css": "/styles.css", "/app.js": "/app.js", "/links.json": "/links.json",
  "/privacy": "/privacy.html", "/privacy.html": "/privacy.html",
  "/terms": "/terms.html", "/terms.html": "/terms.html",
  "/refund": "/refund.html", "/refund.html": "/refund.html",
  "/report-abuse": "/abuse.html", "/abuse.html": "/abuse.html",
  "/logo.svg": "/logo.svg", "/logo.png": "/logo.png",
  "/favicon-32.png": "/favicon-32.png", "/favicon.ico": "/favicon.ico",
  "/apple-touch-icon.png": "/apple-touch-icon.png",
  "/icon-192.png": "/icon-192.png", "/og-image.png": "/og-image.png",
  "/site.webmanifest": "/site.webmanifest", "/consent.js": "/consent.js",
  "/robots.txt": "/robots.txt", "/sitemap.xml": "/sitemap.xml",
  "/a58e9df040a2e45658b81b6b02269237.txt": "/a58e9df040a2e45658b81b6b02269237.txt" };
async function blogAsset(env, request, url, pathname) {
  const host = url.hostname.toLowerCase();
  const isBlogHost = host.startsWith("blog.");
  let blogPath = null;
  if (isBlogHost) blogPath = pathname === "/" ? "index" : pathname.slice(1);
  else if (pathname === "/blog" || pathname === "/blog/") blogPath = "index";
  else if (pathname.startsWith("/blog/")) blogPath = pathname.slice(6);
  if (blogPath === null) return null;
  let file = null;
  if (blogPath === "index") file = "/blog/index.html";
  else if (/^(blog\/)?img\/[a-z0-9-]+\.png$/.test(blogPath))
    file = "/blog/img/" + blogPath.split("/").pop();
  else if (blogPath === "sitemap.xml" || blogPath === "robots.txt")
    file = "/blog/" + blogPath;
  else if (/^[a-z0-9-]+$/.test(blogPath)) file = "/blog/" + blogPath + ".html";
  if (!file) return null;
  return assetFetch(env, request, url, file);
}
async function notFound(env, request, url) {
  const page = await assetFetch(env, request, url, "/404.html");
  if (page) {
    const headers = new Headers(page.headers);
    return new Response(request.method === "HEAD" ? null : page.body,
      { status: 404, headers });
  }
  return fail(404, "Not found.");
}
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
<p class="hint">You're viewing this inside an app's built-in browser, which can break logins, payments and downloads. For the best experience, open this link in Chrome or Safari: tap the <strong>⋯</strong> or share menu and choose <strong>“Open in browser”</strong>.</p>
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
.bio-link{display:flex;align-items:center;justify-content:center;min-height:56px;background:#fff;border:1.5px solid #dbeafe;border-radius:14px;padding:15px 16px;overflow-wrap:anywhere;margin:12px 0;font-weight:700;color:#075985;text-decoration:none;box-shadow:0 6px 18px rgba(27,79,114,.08)}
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
async function runScheduledChecks(env) {
  const links = await allLinks(env);
  const usersById = Object.fromEntries((await allUsers(env)).map((u) => [u.id, u]));
  let checked = 0, broken = 0, alerted = 0, pruned = 0;
  for (const link of links) {
    const hadAgg = !!(link.agg && link.agg.v === 1);
    ensureAgg(link); // backfill aggregates before pruning stored events
    const before = (link.events || []).length;
    const cutoff = now() - EVENT_RETENTION_MS;
    link.events = (link.events || []).filter((e) => new Date(e.at).getTime() >= cutoff);
    if (link.events.length !== before) pruned++;
    if (link.events.length !== before || !hadAgg) await saveLink(env, link);
    const owner = link.ownerId ? usersById[link.ownerId] : null;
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
        const sent = await sendEmail(env, owner.email,
          `⚠️ Your SnipLink /${link.alias} destination looks broken`,
          `<p>Hi ${escapeHtml(owner.name)},</p><p>Our daily check could not reach the destination of ` +
          `<strong>sniplink.xyz/${escapeHtml(link.alias)}</strong> (${escapeHtml(link.url)})` +
          `${status ? ` — it returned HTTP ${status}` : ""}.</p>` +
          `<p>Please check the destination or update the link in your dashboard. ` +
          `We will not email again about this link until it recovers and breaks again.</p>`);
        if (sent) alerted++;
      }
    }
    await saveLink(env, link);
  }
  return { checked, broken, alerted, pruned };
}

// ---------- main handler ----------
async function handle(request, env) {
  const url = new URL(request.url);
  let pathname;
  try { pathname = decodeURIComponent(url.pathname); }
  catch { pathname = url.pathname; }
  const method = request.method;
  const { prices, freeLimit, adminEmail } = cfg(env);

  // www -> apex
  if (url.hostname.toLowerCase().startsWith("www.")) {
    const apex = new URL(url);
    apex.hostname = url.hostname.slice(4);
    return new Response(null, { status: 301, headers: { Location: apex.href } });
  }

  if (pathname === "/health") return json(200, { ok: true });

  // ----- plans / config -----
  if (pathname === "/api/plans" && method === "GET") {
    return json(200, {
      free: { name: "Free", price: 0, linkLimitPerMonth: freeLimit,
        features: ["25 links/month", "Basic link shortening",
          "Random aliases", "Basic click stats", "Standard QR codes"] },
      pro: { name: "Pro", prices: prices.pro, linkLimitPerMonth: cfg(env).proLimit,
        features: ["500 links/month", "Custom aliases", "Full analytics",
          "QR code customisation", "UTM builder", "CSV exports",
          "Password-protected links", "Link expiry & click limits",
          "Titles & tags", "A/B link rotation", "Link-in-bio page",
          "Open-in-browser links", "Broken-link alerts"] },
      business: { name: "Business", prices: prices.business,
        linkLimitPerMonth: null,
        features: ["Unlimited links", "Everything in Pro", "Custom domains",
          "Bulk shortening", "Team members", "Geo redirects",
          "Device redirects", "API keys", "Link scheduling"] },
      enterprise: { name: "Enterprise", custom: true,
        contact: "support@sniplink.xyz", linkLimitPerMonth: null,
        features: ["Unlimited links", "Everything in Business",
          "Custom pricing", "Contact support@sniplink.xyz"] },
      providers: { stripe: !!env.STRIPE_SECRET_KEY,
                   paystack: !!env.PAYSTACK_SECRET_KEY,
                   google: !!(env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET) },
    });
  }

  // ----- auth -----
  if (pathname === "/api/auth/google" && method === "GET") {
    if (!env.GOOGLE_CLIENT_ID || !env.GOOGLE_CLIENT_SECRET)
      return fail(400, "Google sign-in is not configured. Set GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET.");
    const state = randomHex(16);
    const secure = url.protocol === "https:" ? "; Secure" : "";
    const params = new URLSearchParams({
      client_id: env.GOOGLE_CLIENT_ID,
      redirect_uri: `${originOf(env, url)}/api/auth/google/callback`,
      response_type: "code", scope: "openid email profile",
      state, prompt: "select_account" });
    return redirect(`https://accounts.google.com/o/oauth2/v2/auth?${params}`,
      `sniplink_oauth_state=${state}; HttpOnly; Path=/; SameSite=Lax; Max-Age=600${secure}`);
  }
  if (pathname === "/api/auth/google/callback" && method === "GET") {
    const state = url.searchParams.get("state");
    if (!state || state !== parseCookies(request).sniplink_oauth_state)
      return fail(400, "Invalid sign-in state. Please try again.");
    const code = url.searchParams.get("code");
    if (!code) return fail(400, "Google sign-in was cancelled.");
    const tokenRes = await fetch("https://oauth2.googleapis.com/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ code,
        client_id: env.GOOGLE_CLIENT_ID,
        client_secret: env.GOOGLE_CLIENT_SECRET,
        redirect_uri: `${originOf(env, url)}/api/auth/google/callback`,
        grant_type: "authorization_code" }) });
    const tokens = await tokenRes.json();
    if (!tokenRes.ok || !tokens.access_token)
      return fail(401, "Google sign-in failed. Please try again.");
    const profileRes = await fetch("https://www.googleapis.com/oauth2/v3/userinfo",
      { headers: { Authorization: `Bearer ${tokens.access_token}` } });
    const profile = await profileRes.json();
    if (!profileRes.ok || !profile.email || profile.email_verified === false)
      return fail(401, "Google did not return a verified email.");
    let user = await getUserByEmail(env, profile.email);
    if (!user) {
      const email = profile.email.toLowerCase();
      const isAdmin = adminEmail && email === adminEmail;
      user = { id: id(), name: profile.name || email.split("@")[0],
        email, passwordHash: null, googleId: profile.sub,
        role: isAdmin ? "admin" : "user",
        plan: isAdmin ? "business" : "free", planExpiresAt: null,
        banned: false, apiKeys: [], createdAt: now() };
    } else if (!user.googleId) user.googleId = profile.sub;
    if (user.banned) return fail(403, "This account has been banned.");
    await saveUser(env, user);
    await claimTeamInvites(env, user);
    if (user.totpEnabled) {
      const challenge = await createTwoFactorChallenge(env, user, "google");
      return redirect(`${originOf(env, url)}/login?challenge=${challenge}`);
    }
    await recordLogin(env, request, url, user, "google");
    await saveUser(env, user);
    const { token, cookie } = await createSession(env, url, user.id);
    // iOS Safari may discard a cookie set on the cross-site OAuth redirect
    // chain, so also hand the session token to the app in the URL fragment
    // (never sent to the server or logged); app.js exchanges it same-origin
    // via POST /api/auth/session, which re-sets the cookie on a fetch.
    const next = user.role === "admin" ? "/admin" : "/dashboard";
    return redirect(
      `${originOf(env, url)}/login?google=1#session=${token}&next=${next}`, cookie);
  }
  // Manual sign-up requires email verification: start -> code emailed -> verify creates account.
  if ((pathname === "/api/auth/register" || pathname === "/api/auth/register/start") && method === "POST") {
    if (rateLimited("reg:" + clientIp(request), 10, 3600000))
      return fail(429, "Too many sign-ups. Try again later.");
    const body = await readBody(request);
    const email = String(body.email || "").trim().toLowerCase();
    const name = String(body.name || "").trim().slice(0, 80);
    if (!validEmail(email)) return fail(400, "Enter a valid email address.");
    if (!name) return fail(400, "Enter your name.");
    if (String(body.password || "").length < 8)
      return fail(400, "Password must be at least 8 characters.");
    if (await getUserByEmail(env, email))
      return fail(409, "An account with this email already exists. Log in instead.");
    await dbPrimary(env).prepare(`CREATE TABLE IF NOT EXISTS pending_signups (
      email TEXT PRIMARY KEY, data TEXT NOT NULL, expires_at INTEGER NOT NULL)`).run();
    const code = String(crypto.getRandomValues(new Uint32Array(1))[0] % 1000000).padStart(6, "0");
    const pending = { name, email, passwordHash: await hashPassword(String(body.password)),
      codeHash: await sha256(email + ":" + code), attempts: 0, createdAt: now() };
    await dbPrimary(env).prepare("INSERT OR REPLACE INTO pending_signups (email, data, expires_at) VALUES (?, ?, ?)")
      .bind(email, JSON.stringify(pending), now() + 15 * 60000).run();
    const sent = await sendEmail(env, email, "Your SnipLink verification code",
      `<div style="font-family:system-ui,sans-serif;max-width:480px;margin:auto">` +
      `<h2>Verify your email</h2><p>Hi ${name},</p>` +
      `<p>Your SnipLink verification code is:</p>` +
      `<p style="font-size:34px;font-weight:800;letter-spacing:8px;color:#1b4f72">${code}</p>` +
      `<p>Enter it on the sign-up page to create your account. It expires in 15 minutes.</p>` +
      `<p>If you didn't request this, ignore this email.</p></div>`);
    if (!sent && env.ALLOW_DEV_VERIFICATION_CODE !== "1") {
      await dbPrimary(env).prepare("DELETE FROM pending_signups WHERE email = ?").bind(email).run();
      return fail(502, "We couldn't send the verification email. Please try again shortly.");
    }
    return json(200, { ok: true, verificationRequired: true, email,
      ...(env.ALLOW_DEV_VERIFICATION_CODE === "1" ? { devCode: code } : {}),
      message: "We sent a 6-digit verification code to your email." });
  }
  if (pathname === "/api/auth/register/resend" && method === "POST") {
    if (rateLimited("regresend:" + clientIp(request), 5, 3600000))
      return fail(429, "Too many code requests. Try again later.");
    const body = await readBody(request);
    const email = String(body.email || "").trim().toLowerCase();
    const row = await dbPrimary(env).prepare("SELECT data, expires_at FROM pending_signups WHERE email = ?")
      .bind(email).first().catch(() => null);
    if (!row) return fail(400, "No pending sign-up for this email. Start again.");
    const pending = JSON.parse(row.data);
    const code = String(crypto.getRandomValues(new Uint32Array(1))[0] % 1000000).padStart(6, "0");
    pending.codeHash = await sha256(email + ":" + code); pending.attempts = 0;
    await dbPrimary(env).prepare("UPDATE pending_signups SET data = ?, expires_at = ? WHERE email = ?")
      .bind(JSON.stringify(pending), now() + 15 * 60000, email).run();
    const sent = await sendEmail(env, email, "Your SnipLink verification code",
      `<div style="font-family:system-ui,sans-serif;max-width:480px;margin:auto">` +
      `<h2>Verify your email</h2><p>Your new SnipLink verification code is:</p>` +
      `<p style="font-size:34px;font-weight:800;letter-spacing:8px;color:#1b4f72">${code}</p>` +
      `<p>It expires in 15 minutes. If you didn't request this, ignore this email.</p></div>`);
    if (!sent) return fail(502, "We couldn't send the verification email. Please try again shortly.");
    return json(200, { ok: true, message: "A new code is on its way." });
  }
  if (pathname === "/api/auth/register/verify" && method === "POST") {
    if (rateLimited("regverify:" + clientIp(request), 20, 3600000))
      return fail(429, "Too many attempts. Try again later.");
    const body = await readBody(request);
    const email = String(body.email || "").trim().toLowerCase();
    const code = String(body.code || "").trim();
    const row = await dbPrimary(env).prepare("SELECT data, expires_at FROM pending_signups WHERE email = ?")
      .bind(email).first().catch(() => null);
    if (!row || row.expires_at < now())
      return fail(400, "This code has expired. Request a new one.");
    const pending = JSON.parse(row.data);
    if (pending.attempts >= 5) {
      await dbPrimary(env).prepare("DELETE FROM pending_signups WHERE email = ?").bind(email).run();
      return fail(429, "Too many wrong codes. Start sign-up again.");
    }
    if (!timingSafeEqualStr(await sha256(email + ":" + code), pending.codeHash)) {
      pending.attempts++;
      await dbPrimary(env).prepare("UPDATE pending_signups SET data = ? WHERE email = ?")
        .bind(JSON.stringify(pending), email).run();
      return fail(400, "Incorrect code. Check your email and try again.");
    }
    if (await getUserByEmail(env, email))
      return fail(409, "An account with this email already exists. Log in instead.");
    const isAdmin = adminEmail && email === adminEmail;
    const user = { id: id(), name: pending.name, email,
      passwordHash: pending.passwordHash, emailVerified: true,
      role: isAdmin ? "admin" : "user",
      plan: isAdmin ? "business" : "free", planExpiresAt: null,
      banned: false, apiKeys: [], createdAt: now() };
    await saveUser(env, user);
    await dbPrimary(env).prepare("DELETE FROM pending_signups WHERE email = ?").bind(email).run();
    await claimTeamInvites(env, user);
    await recordLogin(env, request, url, user, "signup");
    await saveUser(env, user);
    const { token, cookie } = await createSession(env, url, user.id);
    return json(201, { user: publicUser(user), sessionToken: token },
      { "Set-Cookie": cookie });
  }
  if (pathname === "/api/auth/login" && method === "POST") {
    if (rateLimited("login:" + clientIp(request), 20, 900000))
      return fail(429, "Too many login attempts. Try again later.");
    const body = await readBody(request);
    const user = await getUserByEmail(env, body.email);
    if (!user || !(await verifyPassword(String(body.password || ""), user.passwordHash)))
      return fail(401, "Wrong email or password.");
    if (user.banned) return fail(403, "This account has been banned.");
    await claimTeamInvites(env, user);
    if (user.totpEnabled) {
      const challenge = await createTwoFactorChallenge(env, user, "password");
      return json(200, { requires2fa: true, challenge, expiresInSeconds: 300,
        message: "Enter the 6-digit code from your authenticator app, or a backup code." });
    }
    await recordLogin(env, request, url, user, "password");
    await saveUser(env, user);
    const { token, cookie } = await createSession(env, url, user.id);
    return json(200, { user: publicUser(user), sessionToken: token },
      { "Set-Cookie": cookie });
  }
  if (pathname === "/api/auth/login/2fa" && method === "POST") {
    if (rateLimited("login2fa:" + clientIp(request), 10, 900000))
      return fail(429, "Too many attempts. Try again later.");
    const body = await readBody(request);
    await ensureTwoFactorTable(env);
    const tokenHash = await sha256(String(body.challenge || ""));
    const row = await dbPrimary(env).prepare(
      "SELECT user_id, data, expires_at FROM two_factor_challenges WHERE token_hash = ?")
      .bind(tokenHash).first();
    if (!row || row.expires_at < now()) {
      if (row) await dbPrimary(env).prepare(
        "DELETE FROM two_factor_challenges WHERE token_hash = ?")
        .bind(tokenHash).run();
      return fail(401, "This sign-in attempt has expired. Log in again.");
    }
    const challenge = JSON.parse(row.data);
    const user = await getUserById(env, row.user_id);
    if (!user || !user.totpEnabled) {
      await dbPrimary(env).prepare(
        "DELETE FROM two_factor_challenges WHERE token_hash = ?")
        .bind(tokenHash).run();
      return fail(401, "This sign-in attempt is no longer valid. Log in again.");
    }
    if (user.banned) return fail(403, "This account has been banned.");
    if (!(await verifySecondFactor(user, body.code))) {
      challenge.attempts++;
      if (challenge.attempts >= 5)
        await dbPrimary(env).prepare(
          "DELETE FROM two_factor_challenges WHERE token_hash = ?")
          .bind(tokenHash).run();
      else
        await dbPrimary(env).prepare(
          "UPDATE two_factor_challenges SET data = ? WHERE token_hash = ?")
          .bind(JSON.stringify(challenge), tokenHash).run();
      return fail(401, "Incorrect code. Check your authenticator app and try again.");
    }
    await dbPrimary(env).prepare(
      "DELETE FROM two_factor_challenges WHERE token_hash = ?")
      .bind(tokenHash).run();
    await claimTeamInvites(env, user);
    await recordLogin(env, request, url, user, challenge.method + "+2fa");
    await saveUser(env, user);
    const { token, cookie } = await createSession(env, url, user.id);
    return json(200, { user: publicUser(user), sessionToken: token,
      backupCodesRemaining: backupCodesRemaining(user) },
      { "Set-Cookie": cookie });
  }
  if (pathname === "/api/auth/logout" && method === "POST") {
    for (const token of sessionTokens(request))
      await dbPrimary(env).prepare("DELETE FROM sessions WHERE token_hash = ?")
        .bind(await sha256(token)).run();
    return json(200, { ok: true }, { "Set-Cookie": sessionCookie(url, "", 0) });
  }
  if (pathname === "/api/auth/session" && method === "POST") {
    // Same-origin exchange of the Google sign-in fragment token: validates
    // the session and re-sets the cookie on this fetch response, which
    // Safari persists even when it dropped the OAuth-redirect cookie.
    if (rateLimited("session:" + clientIp(request), 20, 900000))
      return fail(429, "Too many attempts. Try again later.");
    const body = await readBody(request);
    const token = String(body.token || "");
    const found = await lookupSession(env, token);
    if (!found) return fail(401, "This sign-in session is invalid or has expired. Log in again.");
    if (found.user.banned) return fail(403, "This account has been banned.");
    await claimTeamInvites(env, found.user);
    await dbPrimary(env).prepare(
      "UPDATE sessions SET expires_at = ? WHERE token_hash = ?")
      .bind(now() + SESSION_DAYS * 86400000, await sha256(token)).run();
    return json(200, { user: publicUser(found.user), sessionToken: token },
      { "Set-Cookie": sessionCookie(url, token, SESSION_DAYS) });
  }
  if (pathname === "/api/me" && method === "GET") {
    const me = await currentUser(env, request);
    if (me) await claimTeamInvites(env, me);
    // Re-set the session cookie on a same-origin response so Safari keeps
    // it (sliding persistence); lifetime matches the stored session expiry.
    let headers, sessionToken;
    if (me && !me.banned && !request.headers.get("x-api-key")) {
      const token = parseCookies(request).sniplink_session;
      const found = token ? await lookupSession(env, token) : null;
      if (found) {
        headers = { "Set-Cookie": sessionCookie(url, token,
          (found.expiresAt - now()) / 86400000) };
        // Bootstrap the bearer fallback for existing cookie sessions.
        sessionToken = token;
      }
    }
    return json(200, { user: publicUser(me),
      ...(sessionToken ? { sessionToken } : {}) }, headers);
  }
  if (pathname === "/api/auth/forgot" && method === "POST") {
    if (rateLimited("forgot:" + clientIp(request), 10, 3600000))
      return fail(429, "Too many requests. Try again later.");
    const body = await readBody(request);
    const user = await getUserByEmail(env, body.email);
    let devResetUrl = null;
    if (user && !user.banned) {
      const token = randomHex(32);
      await dbPrimary(env).prepare(
        "INSERT OR REPLACE INTO resets (token_hash, user_id, expires_at) VALUES (?, ?, ?)")
        .bind(await sha256(token), user.id, now() + 3600000).run();
      const resetUrl = `${originOf(env, url)}/reset?token=${token}`;
      const sent = await sendEmail(env, user.email, "Reset your SnipLink password",
        `<p>Hi ${user.name},</p><p>Reset your password here (valid 1 hour):</p>` +
        `<p><a href="${resetUrl}">${resetUrl}</a></p>` +
        `<p>If you didn't request this, ignore this email.</p>`);
      if (!sent && env.ALLOW_DEV_RESET_LINK === "1") devResetUrl = resetUrl;
    }
    return json(200, { ok: true,
      message: "If that email has an account, a reset link is on its way.",
      ...(devResetUrl ? { devResetUrl } : {}) });
  }
  if (pathname === "/api/auth/reset" && method === "POST") {
    const body = await readBody(request);
    const tokenHash = await sha256(String(body.token || ""));
    const record = await dbPrimary(env).prepare(
      "SELECT user_id, expires_at FROM resets WHERE token_hash = ?")
      .bind(tokenHash).first();
    if (!record || record.expires_at < now())
      return fail(400, "This reset link is invalid or has expired.");
    if (String(body.password || "").length < 8)
      return fail(400, "Password must be at least 8 characters.");
    const user = await getUserById(env, record.user_id);
    if (!user) return fail(400, "Account not found.");
    user.passwordHash = await hashPassword(String(body.password));
    await saveUser(env, user);
    await dbPrimary(env).prepare("DELETE FROM resets WHERE token_hash = ?").bind(tokenHash).run();
    await dbPrimary(env).prepare("DELETE FROM sessions WHERE user_id = ?").bind(user.id).run();
    await ensureTwoFactorTable(env);
    await dbPrimary(env).prepare("DELETE FROM two_factor_challenges WHERE user_id = ?")
      .bind(user.id).run();
    await sendSecurityAlert(env, user, "Your SnipLink password was changed",
      "Your SnipLink password was changed",
      ["Your password was just reset and all existing sessions were signed out."],
      originOf(env, url));
    return json(200, { ok: true });
  }


  // ----- abuse reports (public) -----
  if (pathname === "/api/report-abuse" && method === "POST") {
    if (rateLimited("abuse:" + clientIp(request), 10, 3600000))
      return fail(429, "Too many reports. Try again later.");
    const body = await readBody(request);
    const reported = String(body.url || "").trim().slice(0, 500);
    if (!reported) return fail(400, "Tell us which link you are reporting.");
    const report = { id: id(), url: reported,
      reason: ["phishing","malware","spam","fraud","other"].includes(body.reason) ? body.reason : "other",
      details: String(body.details || "").slice(0, 2000),
      email: validEmail(body.email) ? String(body.email).trim().toLowerCase() : null,
      status: "open", createdAt: now() };
    await saveAbuseReport(env, report);
    return json(201, { ok: true, id: report.id });
  }

  // ----- public link-in-bio page -----
  const bioMatch = pathname.match(/^\/bio\/([a-z0-9_-]+)$/i);
  if (bioMatch && method === "GET") {
    const username = bioMatch[1].toLowerCase();
    const owner = (await allUsers(env)).find((u) => u.username === username && !u.banned);
    if (!owner || !hasPlan(owner, "pro")) return notFound(env, request, url);
    const mine = (await allLinks(env)).filter((l) =>
      l.ownerId === owner.id && !l.banned &&
      (owner.bioLinks || []).includes(l.alias));
    const ordered = (owner.bioLinks || [])
      .map((a) => mine.find((l) => l.alias === a)).filter(Boolean);
    return new Response(bioPage(owner, ordered, originOf(env, url)),
      { status: 200, headers: { "Content-Type": "text/html; charset=utf-8" } });
  }

  // ----- guest shorten -----
  if (pathname === "/api/guest/shorten" && method === "POST") {
    if (rateLimited("guest:" + clientIp(request), 10, 3600000) ||
        rateLimited("guestday:" + clientIp(request), 30, 86400000))
      return fail(429, "Guest limit reached. Create a free account for more links.");
    const body = await readBody(request);
    const link = await createLink(env, null, { url: body.url });
    return json(201, { link: publicLink(env, url, link) });
  }

  // ----- authenticated area -----
  const user = await currentUser(env, request);
  const requireUser = () => {
    if (!user) return fail(401, "Log in first.");
    if (user.banned) return fail(403, "This account has been banned.");
    return null;
  };

  // ----- account password (create for Google-only / change; session only) -----
  if (pathname === "/api/account/password" && method === "POST") {
    const denied = requireUser(); if (denied) return denied;
    if (request.headers.get("x-api-key"))
      return fail(403, "Password settings need a browser session, not an API key.");
    if (rateLimited("password:" + user.id, 10, 3600000))
      return fail(429, "Too many password requests. Try again later.");
    const body = await readBody(request).catch(() => ({}));
    const newPassword = String(body.newPassword || "");
    if (newPassword.length < 8)
      return fail(400, "Password must be at least 8 characters.");
    const hadPassword = !!user.passwordHash;
    if (hadPassword &&
        !(await verifyPassword(String(body.currentPassword || ""), user.passwordHash)))
      return fail(401, "Your current password is incorrect.");
    user.passwordHash = await hashPassword(newPassword);
    await saveUser(env, user);
    // Sign out every other session; keep the current one(s) presented here.
    const keep = new Set();
    for (const token of sessionTokens(request)) keep.add(await sha256(token));
    const sessions = await dbPrimary(env).prepare(
      "SELECT token_hash, user_id FROM sessions WHERE user_id = ?")
      .bind(user.id).all();
    for (const s of sessions.results || [])
      if (!keep.has(s.token_hash))
        await dbPrimary(env).prepare("DELETE FROM sessions WHERE token_hash = ?")
          .bind(s.token_hash).run();
    await sendSecurityAlert(env, user,
      hadPassword ? "Your SnipLink password was changed"
        : "A password was created for your SnipLink account",
      hadPassword ? "Your SnipLink password was changed"
        : "A password was created for your account",
      [hadPassword
        ? "Your password was just changed in Settings. Other signed-in sessions were signed out."
        : "A password was just created in Settings, so you can now sign in with your email and password as well as Google. Other signed-in sessions were signed out."],
      originOf(env, url));
    return json(200, { ok: true, hasPassword: true, created: !hadPassword,
      user: publicUser(user) });
  }

  // ----- delete account (danger zone; browser session only) -----
  if (pathname === "/api/account/delete" && method === "POST") {
    const denied = requireUser(); if (denied) return denied;
    if (request.headers.get("x-api-key"))
      return fail(403, "Deleting your account needs a browser session, not an API key.");
    if (rateLimited("delete-account:" + user.id, 5, 3600000))
      return fail(429, "Too many delete-account requests. Try again later.");
    if (user.role === "admin")
      return fail(403, "Admin accounts can't be deleted here — this protects the platform. Transfer admin access first, or contact support@sniplink.xyz.");
    const body = await readBody(request).catch(() => ({}));
    if (String(body.confirm || "") !== "DELETE")
      return fail(400, "Type DELETE to confirm account deletion.");
    const byPassword = !!body.password && !!user.passwordHash &&
      (await verifyPassword(String(body.password), user.passwordHash));
    const byCode = !!body.code && !!user.totpEnabled &&
      (await verifySecondFactor(user, body.code));
    if (user.totpEnabled) {
      if (!byPassword && !byCode)
        return fail(401, user.passwordHash
          ? "Enter your password or a valid authenticator / backup code to delete your account."
          : "Enter a valid authenticator / backup code to delete your account.");
    } else if (user.passwordHash && !byPassword) {
      return fail(401, "Your password is incorrect.");
    }
    // Goodbye/security email first, fail-open: never block deletion on email.
    try {
      await sendEmail(env, user.email, "Your SnipLink account was deleted",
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
    await ensureExtraTables(env);
    await ensureTwoFactorTable(env);
    // Team cleanup: drop this user from other owners' teams, and detach
    // members of this user's own workspace.
    for (const other of await allUsers(env)) {
      if (other.id === user.id) continue;
      let dirty = false;
      const members = (other.teamMembers || []).filter(
        (m) => m.userId !== user.id && m.email !== user.email);
      if (members.length !== (other.teamMembers || []).length) {
        other.teamMembers = members; dirty = true;
      }
      if (other.teamOf && other.teamOf.ownerId === user.id) {
        other.teamOf = null; dirty = true;
      }
      if (dirty) await saveUser(env, other);
    }
    await dbPrimary(env).prepare("DELETE FROM links WHERE owner_id = ?")
      .bind(user.id).run();
    await dbPrimary(env).prepare("DELETE FROM custom_domains WHERE owner_id = ?")
      .bind(user.id).run();
    await dbPrimary(env).prepare("DELETE FROM sessions WHERE user_id = ?")
      .bind(user.id).run();
    await dbPrimary(env).prepare("DELETE FROM resets WHERE user_id = ?")
      .bind(user.id).run();
    await dbPrimary(env).prepare(
      "DELETE FROM two_factor_challenges WHERE user_id = ?").bind(user.id).run();
    await dbPrimary(env).prepare("DELETE FROM pending_signups WHERE email = ?")
      .bind(user.email).run();
    await dbPrimary(env).prepare("DELETE FROM users WHERE id = ?")
      .bind(user.id).run();
    return json(200, { ok: true, deleted: true },
      { "Set-Cookie": sessionCookie(url, "", 0) });
  }

  // ----- account security (2FA; browser session only, not API keys) -----
  if (pathname.startsWith("/api/account/2fa")) {
    const denied = requireUser(); if (denied) return denied;
    if (request.headers.get("x-api-key"))
      return fail(403, "Two-factor settings need a browser session, not an API key.");
    if (pathname === "/api/account/2fa" && method === "GET")
      return json(200, twoFactorStatus(user));
    if (rateLimited("2fa:" + user.id, 20, 3600000))
      return fail(429, "Too many two-factor requests. Try again later.");
    const body = await readBody(request).catch(() => ({}));
    if (pathname === "/api/account/2fa/setup" && method === "POST") {
      if (user.totpEnabled)
        return fail(409, "Two-factor authentication is already on. Disable it first to set up a new authenticator.");
      const bytes = new Uint8Array(20); crypto.getRandomValues(bytes);
      const secret = base32Encode(bytes);
      user.totpPendingSecret = secret;
      user.totpPendingAt = now();
      await saveUser(env, user);
      const label = encodeURIComponent("SnipLink:" + user.email);
      const otpauthUrl = `otpauth://totp/${label}?secret=${secret}` +
        `&issuer=SnipLink&algorithm=SHA1&digits=6&period=30`;
      return json(200, { secret,
        manualKey: secret.replace(/(.{4})/g, "$1 ").trim(),
        otpauthUrl, issuer: "SnipLink", account: user.email,
        message: "Add this key to your authenticator app, then enter a 6-digit code to turn 2FA on." });
    }
    if (pathname === "/api/account/2fa/enable" && method === "POST") {
      if (user.totpEnabled)
        return fail(409, "Two-factor authentication is already on.");
      if (!user.totpPendingSecret ||
          now() - (user.totpPendingAt || 0) > 30 * 60000)
        return fail(400, "Start two-factor setup again — the setup key has expired.");
      if (!(await verifyTotp(user.totpPendingSecret, body.code)))
        return fail(401, "Incorrect code. Check your authenticator app and try again.");
      user.totpSecret = user.totpPendingSecret;
      user.totpPendingSecret = null; user.totpPendingAt = null;
      user.totpEnabled = true; user.totpEnabledAt = now();
      const backupCodes = await makeBackupCodes(user);
      await saveUser(env, user);
      await sendSecurityAlert(env, user,
        "Two-factor authentication turned on for SnipLink",
        "Two-factor authentication is on",
        ["An authenticator app is now required to sign in to your account."],
        originOf(env, url));
      return json(200, { enabled: true, backupCodes,
        message: "Save these backup codes somewhere safe. Each works once if you lose your authenticator." });
    }
    if (pathname === "/api/account/2fa/disable" && method === "POST") {
      if (!user.totpEnabled)
        return fail(400, "Two-factor authentication is not on.");
      const byPassword = !!body.password && !!user.passwordHash &&
        (await verifyPassword(String(body.password), user.passwordHash));
      const byCode = !!body.code && (await verifySecondFactor(user, body.code));
      if (!byPassword && !byCode)
        return fail(401, "Enter your password or a valid authenticator / backup code to turn 2FA off.");
      user.totpSecret = null; user.totpPendingSecret = null;
      user.totpPendingAt = null; user.totpEnabled = false;
      user.totpEnabledAt = null; user.backupCodes = [];
      await saveUser(env, user);
      await ensureTwoFactorTable(env);
      await dbPrimary(env).prepare("DELETE FROM two_factor_challenges WHERE user_id = ?")
        .bind(user.id).run();
      await sendSecurityAlert(env, user,
        "Two-factor authentication turned off for SnipLink",
        "Two-factor authentication was turned off",
        ["Your account now signs in with password or Google only."],
        originOf(env, url));
      return json(200, { enabled: false });
    }
    return fail(404, "Not found.");
  }

  if (pathname === "/api/links" && method === "POST") {
    const denied = requireUser(); if (denied) return denied;
    if (rateLimited("create:" + user.id, 120, 3600000))
      return fail(429, "Too many links created. Try again later.");
    const link = await createLink(env, user, await readBody(request));
    return json(201, { link: publicLink(env, url, link) });
  }
  if (pathname === "/api/bulk" && method === "POST") {
    const denied = requireUser(); if (denied) return denied;
    if (rateLimited("bulk:" + user.id, 20, 3600000))
      return fail(429, "Too many bulk requests. Try again later.");
    requirePlan((await workspaceOwner(env, user)) || user,
      "business", "Bulk shortening");
    const body = await readBody(request);
    const urls = Array.isArray(body.urls) ? body.urls.slice(0, 100) : [];
    if (!urls.length) return fail(400, "Send a list of URLs.");
    const created = [], errors = [];
    for (const u of urls) {
      try {
        created.push(publicLink(env, url, await createLink(env, user,
          typeof u === "string" ? { url: u } : u)));
      } catch (e) {
        errors.push({ url: typeof u === "string" ? u : u && u.url,
          error: e.message });
      }
    }
    return json(201, { links: created, errors });
  }
  if (pathname === "/api/my/links" && method === "GET") {
    const denied = requireUser(); if (denied) return denied;
    const wsOwner = await workspaceOwner(env, user);
    const ownerIds = new Set([user.id, wsOwner && wsOwner.id].filter(Boolean));
    const mine = (await allLinks(env))
      .filter((l) => ownerIds.has(l.ownerId))
      .sort((a, b) => b.createdAt - a.createdAt)
      .map((l) => ({ ...publicLink(env, url, l),
        shared: l.ownerId !== user.id, ownerId: l.ownerId }));
    return json(200, { links: mine, plan: publicUser(user).plan,
      workspaceOwnerId: wsOwner ? wsOwner.id : user.id,
      workspacePlan: wsOwner ? normalizedPlan(wsOwner) : null });
  }

  // ----- UTM builder (Pro) -----
  if (pathname === "/api/utm/build" && method === "POST") {
    const denied = requireUser(); if (denied) return denied;
    requirePlan(user, "pro", "UTM builder");
    const body = await readBody(request);
    const target = validUrl(body.url);
    await checkDestinationSafety(env, target);
    const tagged = new URL(target);
    const utm = {};
    for (const key of ["source", "medium", "campaign", "term", "content"]) {
      const value = String(body[key] || "").trim().slice(0, 200);
      if (value) { tagged.searchParams.set("utm_" + key, value); utm[key] = value; }
    }
    return json(200, { url: tagged.href, utm });
  }

  // ----- CSV exports (Pro, own account; rows include team links) -----
  if (pathname === "/api/export/links.csv" && method === "GET") {
    const denied = requireUser(); if (denied) return denied;
    requirePlan(user, "pro", "CSV exports");
    const wsOwner = await workspaceOwner(env, user);
    const ownerIds = new Set([user.id, wsOwner && wsOwner.id].filter(Boolean));
    const rows = [["alias", "shortUrl", "destination", "title", "clicks",
      "createdAt"]];
    for (const l of (await allLinks(env))
        .filter((x) => ownerIds.has(x.ownerId))
        .sort((a, b) => b.createdAt - a.createdAt)) {
      const pub = publicLink(env, url, l);
      rows.push([l.alias, pub.shortUrl, l.url, l.title || "", l.clicks || 0,
        l.createdAt ? new Date(l.createdAt).toISOString() : ""]);
    }
    return new Response(toCsv(rows), { status: 200, headers: {
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": 'attachment; filename="sniplink-links.csv"' } });
  }
  const linkCsv = pathname.match(
    /^\/api\/(?:links|my\/links)\/([a-z0-9_-]+)\/export\.csv$/i);
  if (linkCsv && method === "GET") {
    const denied = requireUser(); if (denied) return denied;
    requirePlan(user, "pro", "CSV exports");
    const link = await getLink(env, linkCsv[1].toLowerCase());
    if (!link || !(await linkAccess(env, user, link)).canView)
      return fail(404, "Link not found.");
    const rows = [["timestamp", "country", "region", "city", "referrer",
      "device", "browser", "os", "utmSource", "utmMedium", "utmCampaign",
      "continent", "matchedRule", "variant", "destination"]];
    for (const e of link.events || [])
      rows.push([e.at || "", e.country || "", e.region || "", e.city || "",
        e.referrer || "", e.device || "", e.browser || "", e.os || "",
        e.utmSource || "", e.utmMedium || "", e.utmCampaign || "",
        e.continent || "", e.matchedRule || "", e.variant || "",
        e.destination || ""]);
    return new Response(toCsv(rows), { status: 200, headers: {
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition":
        `attachment; filename="sniplink-${link.alias}-clicks.csv"` } });
  }

  // ----- team members (Business owner invites; members share workspace) -----
  if (pathname === "/api/team/invite" && method === "POST") {
    const denied = requireUser(); if (denied) return denied;
    requirePlan(user, "business", "Team access");
    const body = await readBody(request);
    const email = String(body.email || "").trim().toLowerCase();
    if (!validEmail(email)) return fail(400, "Enter a valid email address.");
    if (email === user.email)
      return fail(400, "You can't invite yourself.");
    const role = body.role === "admin" ? "admin" : "member";
    user.teamMembers = user.teamMembers || [];
    let member = user.teamMembers.find((m) => m.email === email);
    const invitee = await getUserByEmail(env, email);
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
      await saveUser(env, invitee);
    } else {
      member.status = "invited"; member.userId = null;
    }
    await saveUser(env, user);
    return json(201, { member: { ...member },
      members: user.teamMembers, teamMembers: user.teamMembers });
  }
  if (pathname === "/api/team" && method === "GET") {
    const denied = requireUser(); if (denied) return denied;
    await claimTeamInvites(env, user);
    const wsOwner = await workspaceOwner(env, user);
    const owner = wsOwner || user;
    const members = owner.teamMembers || [];
    const mine = members.find((m) => m.email === user.email);
    const myRole = owner.id === user.id ? "owner"
      : (user.teamOf && user.teamOf.role) || (mine && mine.role) || null;
    return json(200, { owner: publicUser(owner), members,
      teamMembers: members, myRole, workspaceOwnerId: owner.id,
      isOwner: owner.id === user.id });
  }
  const teamDelete = pathname.match(/^\/api\/team\/members\/(.+)$/);
  if (teamDelete && method === "DELETE") {
    const denied = requireUser(); if (denied) return denied;
    let email = teamDelete[1];
    try { email = decodeURIComponent(email); } catch { /* keep raw */ }
    email = email.trim().toLowerCase();
    user.teamMembers = user.teamMembers || [];
    const idx = user.teamMembers.findIndex((m) => m.email === email);
    if (idx < 0) return fail(404, "Team member not found.");
    user.teamMembers.splice(idx, 1);
    await saveUser(env, user);
    const member = await getUserByEmail(env, email);
    if (member && member.teamOf && member.teamOf.ownerId === user.id) {
      member.teamOf = null;
      await saveUser(env, member);
    }
    return json(200, { ok: true, deleted: email,
      members: user.teamMembers, teamMembers: user.teamMembers });
  }

  // ----- custom domains (Business, own account) -----
  if (pathname === "/api/domains" && method === "GET") {
    const denied = requireUser(); if (denied) return denied;
    const mine = (await allCustomDomains(env)).filter((d) => d.ownerId === user.id);
    return json(200, { domains: mine });
  }
  if (pathname === "/api/domains" && method === "POST") {
    const denied = requireUser(); if (denied) return denied;
    requirePlan(user, "business", "Custom domains");
    if (rateLimited("domains:" + user.id, 20, 3600000))
      return fail(429, "Too many domain requests. Try again later.");
    const body = await readBody(request);
    const domain = String(body.domain || "").trim().toLowerCase()
      .replace(/^https?:\/\//, "").replace(/\/.*$/, "");
    if (!/^(?=.{4,253}$)([a-z0-9-]+\.)+[a-z]{2,}$/.test(domain) ||
        domain === "sniplink.xyz" || domain.endsWith(".sniplink.xyz"))
      return fail(400, "Enter a valid domain or subdomain you own, e.g. go.yourbrand.com.");
    const existing = await getCustomDomain(env, domain);
    if (existing && existing.ownerId !== user.id)
      return fail(409, "That domain is already claimed by another account.");
    const rec = existing || { domain, ownerId: user.id, verified: false,
      token: randomHex(16), createdAt: now(), verifiedAt: null };
    await saveCustomDomain(env, rec);
    return json(201, { domain: rec,
      instructions: {
        txt: { name: `_sniplink.${domain}`, value: `sniplink-verify=${rec.token}` },
        cname: { name: domain, value: "sniplink.xyz" },
        note: "Add the TXT record to prove ownership, then verify. Point the domain at SnipLink with the CNAME; final activation on Cloudflare (custom hostname) may also be required before links resolve on it." } });
  }
  const domainMatch = pathname.match(/^\/api\/domains\/([a-z0-9.-]+)(\/verify)?$/i);
  if (domainMatch && (method === "POST" || method === "DELETE")) {
    const denied = requireUser(); if (denied) return denied;
    const domain = domainMatch[1].toLowerCase();
    const rec = await getCustomDomain(env, domain);
    if (!rec || rec.ownerId !== user.id) return fail(404, "Domain not found.");
    if (method === "DELETE") {
      await deleteCustomDomain(env, domain);
      return json(200, { deleted: domain });
    }
    rec.verified = await verifyDomainTxt(domain, rec.token);
    rec.verifiedAt = rec.verified ? now() : null;
    await saveCustomDomain(env, rec);
    return json(200, { domain: rec,
      message: rec.verified ? "Domain verified ✓"
        : "TXT record not found yet. DNS can take a while to propagate — try again shortly." });
  }

  // ----- link-in-bio settings (Pro, own account) -----
  if (pathname === "/api/bio" && method === "GET") {
    const denied = requireUser(); if (denied) return denied;
    return json(200, { username: user.username || null,
      bioTitle: user.bioTitle || null, bioText: user.bioText || null,
      bioLinks: user.bioLinks || [],
      bioUrl: user.username ? `${originOf(env, url)}/bio/${user.username}` : null });
  }
  if (pathname === "/api/bio" && method === "POST") {
    const denied = requireUser(); if (denied) return denied;
    requirePlan(user, "pro", "Link-in-bio page");
    const body = await readBody(request);
    const username = String(body.username || "").trim().toLowerCase();
    if (!/^[a-z0-9][a-z0-9_-]{2,29}$/.test(username) || RESERVED.has(username))
      return fail(400, "Username must be 3–30 characters: letters, numbers, hyphens, underscores.");
    const taken = (await allUsers(env))
      .some((u) => u.username === username && u.id !== user.id);
    if (taken) return fail(409, "That username is taken.");
    user.username = username;
    user.bioTitle = body.bioTitle ? String(body.bioTitle).slice(0, 80) : null;
    user.bioText = body.bioText ? String(body.bioText).slice(0, 280) : null;
    const wanted = Array.isArray(body.bioLinks) ? body.bioLinks.slice(0, 30) : [];
    const mine = new Set((await allLinks(env))
      .filter((l) => l.ownerId === user.id).map((l) => l.alias));
    user.bioLinks = wanted.map((a) => String(a).toLowerCase()).filter((a) => mine.has(a));
    await saveUser(env, user);
    return json(200, { username, bioUrl: `${originOf(env, url)}/bio/${username}`,
      bioLinks: user.bioLinks });
  }

  const myLink = pathname.match(/^\/api\/my\/links\/([a-z0-9_-]+)(\/stats)?$/i);
  if (myLink) {
    const denied = requireUser(); if (denied) return denied;
    const link = await getLink(env, myLink[1].toLowerCase());
    const access = link ? await linkAccess(env, user, link) : null;
    if (!link || !access.canView) return fail(404, "Link not found.");
    if (myLink[2] && method === "GET") {
      const full = planRank(gateUserFor(user, access.owner)) >= PLAN_RANK.pro;
      return json(200, summarise(link, full));
    }
    if (method === "DELETE") {
      if (!access.canManage)
        return fail(403, "Team members can view but not delete this link.");
      await deleteLink(env, link.alias);
      return json(200, { deleted: link.alias });
    }
    if (method === "PATCH") {
      if (!access.canManage)
        return fail(403, "Team members can view but not edit this link.");
      const gate = gateUserFor(user, access.owner);
      requirePlan(gate, "pro", "Link editing");
      await applyLinkEdit(env, link, await readBody(request), user, gate);
      await saveLink(env, link);
      return json(200, { link: publicLink(env, url, link) });
    }
  }

  // ----- QR codes (standard free; customisation Pro owner) -----
  const qrMatch = pathname.match(/^\/api\/qr\/([a-z0-9_-]+)$/i);
  if (qrMatch && method === "GET") {
    if (user && user.banned) return fail(403, "This account has been banned.");
    const link = await getLink(env, qrMatch[1].toLowerCase());
    const q0 = url.searchParams;
    const wantsCustom = ["color", "bgcolor", "size", "margin"]
      .some((k) => q0.has(k));
    if (wantsCustom) {
      if (!user) requirePlan(null, "pro", "QR code customisation");
      if (!link) return fail(404, "Link not found.");
      const access = await linkAccess(env, user, link);
      if (!access.canView && !access.isAdmin)
        requirePlan(null, "pro", "QR code customisation");
      requirePlan(gateUserFor(user, access.owner), "pro",
        "QR code customisation");
    }
    if (!link) return fail(404, "Link not found.");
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
      if (!m) return fail(400, "Invalid QR size.");
      const w = Math.min(1024, Math.max(64, Number(m[1])));
      const h = Math.min(1024, Math.max(64, Number(m[2] || m[1])));
      size = `${w}x${h}`;
    }
    const params = new URLSearchParams({ size, data: publicLink(env, url, link).shortUrl });
    if (q.has("color")) {
      const c = hex(q.get("color"));
      if (!c) return fail(400, "color must be a hex value like 1b4f72.");
      params.set("color", c);
    }
    if (q.has("bgcolor")) {
      const c = hex(q.get("bgcolor"));
      if (!c) return fail(400, "bgcolor must be a hex value like ffffff.");
      params.set("bgcolor", c);
    }
    if (q.has("margin")) {
      const margin = Number(q.get("margin"));
      if (!Number.isInteger(margin) || margin < 0 || margin > 50)
        return fail(400, "margin must be a whole number from 0 to 50.");
      params.set("margin", String(margin));
    }
    return redirect(
      "https://api.qrserver.com/v1/create-qr-code/?" + params.toString());
  }

  // ----- API keys (Business) -----
  if (pathname === "/api/api-keys" && method === "GET") {
    const denied = requireUser(); if (denied) return denied;
    return json(200, { keys: (user.apiKeys || [])
      .map((k) => ({ id: k.id, label: k.label, createdAt: k.createdAt })) });
  }
  if (pathname === "/api/api-keys" && method === "POST") {
    const denied = requireUser(); if (denied) return denied;
    requirePlan(user, "business", "API access");
    const body = await readBody(request);
    const key = "snip_" + randomHex(24);
    user.apiKeys = user.apiKeys || [];
    user.apiKeys.push({ id: id(), label: String(body.label || "API key").slice(0, 60),
      hash: await sha256(key), createdAt: now() });
    await saveUser(env, user);
    return json(201, { key, note: "Copy it now — it won't be shown again." });
  }
  const keyMatch = pathname.match(/^\/api\/api-keys\/([\w-]+)$/);
  if (keyMatch && method === "DELETE") {
    const denied = requireUser(); if (denied) return denied;
    user.apiKeys = (user.apiKeys || []).filter((k) => k.id !== keyMatch[1]);
    await saveUser(env, user);
    return json(200, { ok: true });
  }

  // ----- checkout (USD via Stripe) -----
  if (pathname === "/api/checkout" && method === "POST") {
    const denied = requireUser(); if (denied) return denied;
    const { tier, period } = parseCheckout(await readBody(request));
    const checkoutUrl = await stripeCheckout(env, url, user, tier, period);
    return json(200, { checkoutUrl, plan: tier, tier, period });
  }
  if (pathname === "/api/checkout/verify" && method === "GET") {
    const denied = requireUser(); if (denied) return denied;
    const ok = url.searchParams.get("provider") === "paystack"
      ? await paystackVerify(env, url.searchParams.get("reference") || "")
      : await stripeVerify(env, url.searchParams.get("session_id") || "");
    const fresh = (await getUserById(env, user.id)) || user;
    return json(200, { paid: ok, user: publicUser(fresh) });
  }
  if (pathname === "/api/webhooks/stripe" && method === "POST") {
    const raw = await request.text();
    const secret = env.STRIPE_WEBHOOK_SECRET;
    if (secret) {
      const sig = String(request.headers.get("stripe-signature") || "");
      const parts = Object.fromEntries(sig.split(",").map((p) => p.split("=")));
      const expected = await hmacHex("SHA-256", secret, `${parts.t}.${raw}`);
      if (!parts.v1 || !timingSafeEqualStr(expected, parts.v1))
        return fail(400, "Bad signature");
    }
    const event = JSON.parse(raw);
    if (event.type === "checkout.session.completed") {
      const s = event.data.object;
      const buyer = await getUserById(env, s.metadata?.userId);
      if (buyer && !(await alreadyPaid(env, s.id)))
        await activatePlan(env, buyer, s.metadata?.plan || "pro",
          s.metadata?.period, "stripe", s.id);
    }
    return json(200, { received: true });
  }
  if (pathname === "/api/webhooks/paystack" && method === "POST") {
    const raw = await request.text();
    const secret = env.PAYSTACK_SECRET_KEY;
    if (secret) {
      const expected = await hmacHex("SHA-512", secret, raw);
      if (!timingSafeEqualStr(expected,
          String(request.headers.get("x-paystack-signature") || "")))
        return fail(400, "Bad signature");
    }
    const event = JSON.parse(raw);
    if (event.event === "charge.success") {
      const d = event.data;
      const buyer = await getUserById(env, d.metadata?.userId);
      if (buyer && !(await alreadyPaid(env, d.reference)))
        await activatePlan(env, buyer, d.metadata?.plan || "pro",
          d.metadata?.period, "paystack", d.reference);
    }
    return json(200, { received: true });
  }

  // ----- admin -----
  if (pathname.startsWith("/api/admin/")) {
    if (!user || user.role !== "admin") return fail(403, "Admins only.");
    if (pathname === "/api/admin/overview" && method === "GET") {
      const users = await allUsers(env);
      const links = await allLinks(env);
      const payments = await allPayments(env);
      return json(200, {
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
        revenue: payments.reduce((s, p) => s + (p.amount || 0), 0),
        payments: payments.slice(-20).reverse(),
      });
    }
    if (pathname === "/api/admin/abuse-reports" && method === "GET") {
      return json(200, { reports: await allAbuseReports(env) });
    }
    if (pathname === "/api/admin/users" && method === "GET") {
      const links = await allLinks(env);
      return json(200, { users: (await allUsers(env))
        .sort((a, b) => b.createdAt - a.createdAt)
        .map((u) => ({ ...publicUser(u),
          linkCount: links.filter((l) => l.ownerId === u.id).length,
          totalClicks: links.filter((l) => l.ownerId === u.id)
            .reduce((s, l) => s + (l.clicks || 0), 0) })) });
    }
    if (pathname === "/api/admin/links" && method === "GET") {
      const usersById = Object.fromEntries(
        (await allUsers(env)).map((u) => [u.id, u]));
      return json(200, { links: (await allLinks(env))
        .sort((a, b) => b.createdAt - a.createdAt)
        .map((l) => ({ ...publicLink(env, url, l),
          ownerEmail: l.ownerId && usersById[l.ownerId]
            ? usersById[l.ownerId].email : "guest" })) });
    }
    const adminUser = pathname.match(
      /^\/api\/admin\/users\/([\w-]+)\/(ban|unban|grant-premium|revoke-premium|grant-plan)$/);
    if (adminUser && method === "POST") {
      const target = await getUserById(env, adminUser[1]);
      if (!target) return fail(404, "User not found.");
      if (target.role === "admin" && adminUser[2] === "ban")
        return fail(400, "You can't ban an admin.");
      if (adminUser[2] === "ban") {
        target.banned = true;
        await dbPrimary(env).prepare("DELETE FROM sessions WHERE user_id = ?")
          .bind(target.id).run();
      }
      if (adminUser[2] === "unban") target.banned = false;
      if (adminUser[2] === "grant-plan") {
        const body = await readBody(request);
        const plan = String(body.plan || body.tier || "").toLowerCase();
        if (!(plan in PLAN_RANK))
          return fail(400,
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
      await saveUser(env, target);
      return json(200, { user: publicUser(target) });
    }
    const adminLink = pathname.match(/^\/api\/admin\/links\/([a-z0-9_-]+)\/(ban|unban)$/i);
    if (adminLink && method === "POST") {
      const link = await getLink(env, adminLink[1].toLowerCase());
      if (!link) return fail(404, "Link not found.");
      link.banned = adminLink[2] === "ban";
      await saveLink(env, link);
      return json(200, { link: publicLink(env, url, link) });
    }
    const adminOneLink = pathname.match(/^\/api\/admin\/links\/([a-z0-9_-]+)$/i);
    if (adminOneLink && method === "DELETE") {
      const alias = adminOneLink[1].toLowerCase();
      if (!(await getLink(env, alias))) return fail(404, "Link not found.");
      await deleteLink(env, alias);
      return json(200, { deleted: alias });
    }
    if (adminOneLink && method === "GET") {
      const link = await getLink(env, adminOneLink[1].toLowerCase());
      if (!link) return fail(404, "Link not found.");
      const owner = link.ownerId ? await getUserById(env, link.ownerId) : null;
      return json(200, {
        link: { ...publicLink(env, url, link),
          ownerEmail: owner ? owner.email : "guest",
          ownerName: owner ? owner.name : null,
          geoRedirects: link.geoRedirects || [] },
        stats: summarise(link, true),
      });
    }
    if (adminOneLink && method === "PATCH") {
      const alias = adminOneLink[1].toLowerCase();
      const link = await getLink(env, alias);
      if (!link) return fail(404, "Link not found.");
      const body = await readBody(request);
      await applyLinkEdit(env, link, body, user);
      if (body.banned !== undefined) link.banned = !!body.banned;
      if (body.newAlias) {
        const next = String(body.newAlias).trim().toLowerCase();
        if (!/^[a-z0-9][a-z0-9_-]{1,39}$/.test(next))
          return fail(400, "Alias must be 2-40 letters, numbers, - or _.");
        if (RESERVED.has(next)) return fail(400, "That alias is reserved.");
        if (next !== alias && (await getLink(env, next)))
          return fail(409, "That alias is already taken.");
        if (next !== alias) {
          await deleteLink(env, alias);
          link.alias = next;
        }
      }
      await saveLink(env, link);
      return json(200, { link: publicLink(env, url, link) });
    }
    return fail(404, "Unknown admin endpoint.");
  }

  // ----- legacy API (v1 compatibility) -----
  if (pathname === "/api/shorten" && method === "POST") {
    const denied = requireUser(); if (denied) return denied;
    const link = await createLink(env, user, await readBody(request));
    return json(201, { alias: link.alias, url: link.url,
      geoRedirects: link.geoRedirects,
      shortUrl: `${originOf(env, url)}/${link.alias}` });
  }
  const legacyStats = pathname.match(/^\/api\/stats\/([a-z0-9_-]+)$/i);
  if (legacyStats && method === "GET") {
    const denied = requireUser(); if (denied) return denied;
    const link = await getLink(env, legacyStats[1].toLowerCase());
    const access = link ? await linkAccess(env, user, link) : null;
    if (!link || !access.canView) return fail(404, "Link not found.");
    return json(200, summarise(link,
      planRank(gateUserFor(user, access.owner)) >= PLAN_RANK.pro));
  }
  if (pathname.startsWith("/api/")) return fail(404, "Unknown endpoint.");

  // ----- blog + static assets -----
  if (method === "GET" || method === "HEAD") {
    const blog = await blogAsset(env, request, url, pathname);
    if (blog) return blog;
    if (SPA_PATHS.has(pathname)) {
      const asset = await assetFetch(env, request, url, "/index.html");
      if (asset) return asset;
    }
    if (STATIC_MAP[pathname]) {
      const asset = await assetFetch(env, request, url, STATIC_MAP[pathname]);
      if (asset) return asset;
    }
  }

  // ----- short-link redirect (takes precedence over assets) -----
  const alias = pathname.slice(1).toLowerCase();
  if (/^[a-z0-9][a-z0-9_-]*$/.test(alias) && method === "GET") {
    const link = await getLink(env, alias);
    if (link) {
      const owner = link.ownerId ? await getUserById(env, link.ownerId) : null;
      if (link.banned || (owner && owner.banned))
        return json(403, { error: "This link has been disabled." });
      if (link.activateAt && now() < link.activateAt)
        return new Response(schedulePage(link, true), { status: 200,
          headers: { "Content-Type": "text/html; charset=utf-8",
            "Cache-Control": "no-store" } });
      if (link.deactivateAt && now() > link.deactivateAt)
        return new Response(schedulePage(link, false), { status: 410,
          headers: { "Content-Type": "text/html; charset=utf-8",
            "Cache-Control": "no-store" } });
      if (link.expiresAt && now() > link.expiresAt)
        return json(410, { error: "This link has expired." });
      if (link.clickLimit && (link.clicks || 0) >= link.clickLimit)
        return json(410, { error: "This link has reached its click limit." });
      if (link.passwordHash)
        return new Response(passwordPage(alias), { status: 200,
          headers: { "Content-Type": "text/html; charset=utf-8" } });
      const host = url.hostname.toLowerCase();
      const isMainHost = host === "sniplink.xyz" || host.endsWith(".workers.dev") ||
        host === "localhost";
      if (!isMainHost) {
        const rec = await getCustomDomain(env, host);
        if (!rec || !rec.verified || link.customDomain !== host)
          return notFound(env, request, url);
      }
      const geo = await resolveGeo(env, request);
      const ua = request.headers.get("user-agent") || "";
      const destination = resolveDestination(link, geo, ua);
      await recordClick(env, request, url, link, geo, destination);
      if (link.openInBrowser && isInAppBrowser(ua) &&
          url.searchParams.get("inapp") !== "1")
        return new Response(interstitialPage(destination.url), { status: 200,
          headers: { "Content-Type": "text/html; charset=utf-8",
            "Cache-Control": "no-store" } });
      return redirect(destination.url);
    }
  }
  const unlock = pathname.match(/^\/([a-z0-9_-]+)\/unlock$/i);
  if (unlock && method === "POST") {
    const target = await getLink(env, unlock[1].toLowerCase());
    if (!target || !target.passwordHash) return fail(404, "Link not found.");
    if (target.activateAt && now() < target.activateAt)
      return fail(403, "This link is scheduled and not active yet.");
    if (target.deactivateAt && now() > target.deactivateAt)
      return fail(410, "This link is no longer active.");
    const body = await readBody(request);
    if (!(await verifyPassword(String(body.password || ""), target.passwordHash)))
      return fail(401, "Wrong password.");
    const geo = await resolveGeo(env, request);
    const destination = resolveDestination(target, geo,
      request.headers.get("user-agent") || "");
    await recordClick(env, request, url, target, geo, destination);
    return json(200, { url: destination.url });
  }

  // ----- asset fallback, then 404 -----
  if (method === "GET" || method === "HEAD") {
    const asset = await assetFetch(env, request, url, pathname);
    if (asset) return asset;
    return notFound(env, request, url);
  }
  return notFound(env, request, url);
}

export default {
  async scheduled(event, env, ctx) {
    ctx.waitUntil(runScheduledChecks(env));
  },
  async fetch(request, env) {
    try {
      return await handle(request, env);
    } catch (err) {
      return json(err.status || 400, { error: err.message || "Bad request",
        ...(err.code ? { code: err.code } : {}),
        ...(err.requiredPlan ? { requiredPlan: err.requiredPlan } : {}) });
    }
  },
};
