/**
 * SnipLink — Cloudflare Workers + D1 port of server.js.
 * Same API routes / response shapes as the Node version (app.js unchanged).
 * Static files are served from the ASSETS binding (see build-public.sh).
 * Entities are stored as JSON in D1 `data` columns (see schema.sql).
 *
 * Env vars / secrets:
 *   ADMIN_EMAIL, BASE_URL, IP_SALT, FREE_LINK_LIMIT,
 *   PREMIUM_MONTHLY_USD/NGN, PREMIUM_YEARLY_USD/NGN,
 *   GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET,
 *   STRIPE_SECRET_KEY, STRIPE_WEBHOOK_SECRET, PAYSTACK_SECRET_KEY,
 *   RESEND_API_KEY, MAIL_FROM, GEO_LOOKUP, ALLOW_DEV_RESET_LINK
 */
const MAX_EVENTS = 1000;
const SESSION_DAYS = 30;
const PBKDF2_ITERATIONS = 100000;
const RESERVED = new Set(["index", "404", "links", "app", "styles", "api",
  "admin", "health", "login", "signup", "pricing", "dashboard", "favicon.ico",
  "privacy", "terms", "blog"]);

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
    prices: {
      monthly: { usd: Number(env.PREMIUM_MONTHLY_USD) || 9,
                 ngn: Number(env.PREMIUM_MONTHLY_NGN) || 5000, days: 30 },
      yearly:  { usd: Number(env.PREMIUM_YEARLY_USD) || 79,
                 ngn: Number(env.PREMIUM_YEARLY_NGN) || 45000, days: 365 },
    },
  };
}

// ---------- D1 store (JSON in `data` columns) ----------
const parseRow = (row) => (row ? JSON.parse(row.data) : null);
async function getUserById(env, userId) {
  if (!userId) return null;
  return parseRow(await env.DB.prepare(
    "SELECT data FROM users WHERE id = ?").bind(userId).first());
}
async function getUserByEmail(env, email) {
  const e = String(email || "").trim().toLowerCase();
  return parseRow(await env.DB.prepare(
    "SELECT data FROM users WHERE email = ?").bind(e).first());
}
async function allUsers(env) {
  const { results } = await env.DB.prepare("SELECT data FROM users").all();
  return results.map(parseRow);
}
async function saveUser(env, user) {
  await env.DB.prepare("INSERT OR REPLACE INTO users (id, email, data) VALUES (?, ?, ?)")
    .bind(user.id, user.email, JSON.stringify(user)).run();
}
async function getLink(env, alias) {
  return parseRow(await env.DB.prepare(
    "SELECT data FROM links WHERE alias = ?").bind(alias).first());
}
async function allLinks(env) {
  const { results } = await env.DB.prepare("SELECT data FROM links").all();
  return results.map(parseRow);
}
async function saveLink(env, link) {
  await env.DB.prepare(
    "INSERT OR REPLACE INTO links (alias, owner_id, data) VALUES (?, ?, ?)")
    .bind(link.alias, link.ownerId || null, JSON.stringify(link)).run();
}
async function deleteLink(env, alias) {
  await env.DB.prepare("DELETE FROM links WHERE alias = ?").bind(alias).run();
}
async function allPayments(env) {
  const { results } = await env.DB.prepare("SELECT data FROM payments").all();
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
function validUrl(raw) {
  let value = String(raw || "").trim();
  if (!/^[a-z][a-z0-9+.-]*:/i.test(value)) value = "https://" + value;
  const url = new URL(value);
  if (!["http:", "https:"].includes(url.protocol))
    throw new Error("Only http/https URLs are allowed.");
  if (!url.hostname.includes(".")) throw new Error("Enter a complete web address.");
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
  return `sniplink_session=${token}; HttpOnly; Path=/; SameSite=Lax; Max-Age=${maxAgeDays * 86400}${secure}`;
}
async function createSession(env, url, userId) {
  const token = randomHex(32);
  await env.DB.prepare(
    "INSERT OR REPLACE INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)")
    .bind(await sha256(token), userId, now() + SESSION_DAYS * 86400000).run();
  return sessionCookie(url, token, SESSION_DAYS);
}
async function currentUser(env, request) {
  const apiKey = request.headers.get("x-api-key");
  if (apiKey) {
    const keyHash = await sha256(apiKey);
    for (const user of await allUsers(env))
      if ((user.apiKeys || []).some((k) => k.hash === keyHash)) return user;
    return null;
  }
  const token = parseCookies(request).sniplink_session;
  if (!token) return null;
  const session = await env.DB.prepare(
    "SELECT user_id, expires_at FROM sessions WHERE token_hash = ?")
    .bind(await sha256(token)).first();
  if (!session || session.expires_at < now()) return null;
  return getUserById(env, session.user_id);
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
async function recordClick(env, request, url, link, geo, destination) {
  link.clicks = (link.clicks || 0) + 1;
  link.lastClickAt = now();
  const referrer = String(request.headers.get("referer") ||
    request.headers.get("referrer") || "").slice(0, 500);
  let referrerHost = "Direct";
  try { if (referrer) referrerHost = new URL(referrer).hostname; } catch { /* Direct */ }
  const ip = clientIp(request);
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
    ...parseUserAgent(request.headers.get("user-agent")),
    language: String(request.headers.get("accept-language") || "").split(",")[0] || null,
    visitor: ip ? (await sha256(cfg(env).ipSalt + ip)).slice(0, 16) : null,
  });
  if (link.events.length > MAX_EVENTS)
    link.events.splice(0, link.events.length - MAX_EVENTS);
  await saveLink(env, link);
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
function publicLink(env, url, link) {
  const origin = originOf(env, url);
  return { alias: link.alias, url: link.url, title: link.title || null,
    tags: link.tags || [], shortUrl: `${origin}/${link.alias}`,
    clicks: link.clicks || 0, createdAt: link.createdAt,
    expiresAt: link.expiresAt || null, clickLimit: link.clickLimit || null,
    hasPassword: !!link.passwordHash, banned: !!link.banned,
    geoRedirects: link.geoRedirects || [],
    qrUrl: `${origin}/api/qr/${link.alias}` };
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

// ---------- payments ----------
async function activatePremium(env, user, plan, provider, reference) {
  const { prices } = cfg(env);
  const start = Math.max(now(), user.planExpiresAt || 0);
  user.plan = "premium";
  user.planExpiresAt = start + prices[plan].days * 86400000;
  const payment = { id: id(), userId: user.id, email: user.email, plan,
    provider, reference, at: now(),
    amount: provider === "paystack" ? prices[plan].ngn : prices[plan].usd,
    currency: provider === "paystack" ? "NGN" : "USD" };
  await saveUser(env, user);
  await env.DB.prepare(
    "INSERT OR REPLACE INTO payments (id, data, created_at) VALUES (?, ?, ?)")
    .bind(payment.id, JSON.stringify(payment), payment.at).run();
}
async function alreadyPaid(env, reference) {
  return (await allPayments(env)).some((p) => p.reference === reference);
}
async function stripeCheckout(env, url, user, plan) {
  if (!env.STRIPE_SECRET_KEY)
    throw new Error("Stripe is not configured. Set STRIPE_SECRET_KEY.");
  const form = new URLSearchParams({
    mode: "payment",
    success_url: `${originOf(env, url)}/#/checkout-success?provider=stripe&session_id={CHECKOUT_SESSION_ID}`,
    cancel_url: `${originOf(env, url)}/#/pricing`,
    customer_email: user.email,
    "line_items[0][quantity]": "1",
    "line_items[0][price_data][currency]": "usd",
    "line_items[0][price_data][unit_amount]": String(cfg(env).prices[plan].usd * 100),
    "line_items[0][price_data][product_data][name]": `SnipLink Premium (${plan})`,
    "metadata[userId]": user.id, "metadata[plan]": plan,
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
    await activatePremium(env, user, data.metadata.plan || "monthly", "stripe", data.id);
  return true;
}
async function paystackCheckout(env, url, user, plan) {
  if (!env.PAYSTACK_SECRET_KEY)
    throw new Error("Paystack is not configured. Set PAYSTACK_SECRET_KEY.");
  const reference = `snip_${id()}`;
  const res = await fetch("https://api.paystack.co/transaction/initialize", {
    method: "POST",
    headers: { Authorization: `Bearer ${env.PAYSTACK_SECRET_KEY}`,
      "Content-Type": "application/json" },
    body: JSON.stringify({ email: user.email,
      amount: cfg(env).prices[plan].ngn * 100, reference,
      callback_url: `${originOf(env, url)}/#/checkout-success?provider=paystack&reference=${reference}`,
      metadata: { userId: user.id, plan } }),
  });
  const data = await res.json();
  if (!res.ok || !data.data?.authorization_url)
    throw new Error(data.message || "Paystack checkout failed.");
  return data.data.authorization_url;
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
    await activatePremium(env, user, data.data.metadata.plan || "monthly", "paystack", reference);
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
async function createLink(env, user, body) {
  const target = validUrl(body.url);
  const premium = isPremium(user);
  let alias = String(body.alias || "").trim().toLowerCase();
  if (alias) {
    premiumOnly(user, "Custom aliases");
    if (!/^[a-z0-9][a-z0-9_-]{1,39}$/.test(alias))
      throw new Error("Alias must be 2–40 characters: letters, numbers, hyphens, underscores.");
    if (RESERVED.has(alias)) throw new Error("That alias is reserved.");
    if (await getLink(env, alias)) {
      const err = new Error("Alias already taken."); err.status = 409; throw err;
    }
  } else alias = await randomAlias(env);

  const geoRedirects = normaliseGeoRedirects(body.geoRedirects ?? body.geo);
  if (geoRedirects.length) premiumOnly(user, "Geo redirects");
  if (body.password) premiumOnly(user, "Password-protected links");
  if (body.expiresAt) premiumOnly(user, "Link expiry");
  if (body.clickLimit) premiumOnly(user, "Click limits");
  if (body.title || (body.tags && body.tags.length)) premiumOnly(user, "Titles and tags");

  if (!premium && user) {
    const monthStart = new Date(); monthStart.setDate(1); monthStart.setHours(0, 0, 0, 0);
    const mine = (await allLinks(env))
      .filter((l) => l.ownerId === user.id && l.createdAt >= monthStart.getTime()).length;
    const limit = cfg(env).freeLimit;
    if (mine >= limit) {
      const err = new Error(
        `Free plan limit reached (${limit} links/month). Upgrade to Premium for unlimited links.`);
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
    passwordHash: body.password ? await hashPassword(String(body.password)) : null,
    banned: false,
  };
  await saveLink(env, link);
  return link;
}
async function applyLinkEdit(link, body) {
  if (body.url) link.url = validUrl(body.url);
  if (body.title !== undefined) link.title = body.title ? String(body.title).slice(0, 120) : null;
  if (body.tags !== undefined) link.tags = Array.isArray(body.tags) ? body.tags.slice(0, 10).map(String) : [];
  if (body.geoRedirects !== undefined) link.geoRedirects = normaliseGeoRedirects(body.geoRedirects);
  if (body.expiresAt !== undefined)
    link.expiresAt = body.expiresAt ? Date.parse(body.expiresAt) : null;
  if (body.clickLimit !== undefined)
    link.clickLimit = body.clickLimit ? Number(body.clickLimit) : null;
  if (body.password !== undefined)
    link.passwordHash = body.password ? await hashPassword(String(body.password)) : null;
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
  "/logo.svg": "/logo.svg", "/logo.png": "/logo.png",
  "/favicon-32.png": "/favicon-32.png", "/favicon.ico": "/favicon-32.png",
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
        features: ["Shorten links", `${freeLimit} links/month`,
          "Basic click count", "Links never expire"] },
      premium: { name: "Premium", prices,
        features: ["Unlimited links", "Custom aliases", "Geo redirects",
          "Full analytics: country, city, referrer, UTM, device",
          "QR codes", "Password-protected links", "Link expiry & click limits",
          "Bulk shortening", "API access", "Titles, tags & link editing"] },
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
        plan: isAdmin ? "premium" : "free", planExpiresAt: null,
        banned: false, apiKeys: [], createdAt: now() };
    } else if (!user.googleId) user.googleId = profile.sub;
    if (user.banned) return fail(403, "This account has been banned.");
    await saveUser(env, user);
    const cookie = await createSession(env, url, user.id);
    return redirect(
      `${originOf(env, url)}/#/${user.role === "admin" ? "admin" : "dashboard"}`, cookie);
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
    await env.DB.prepare(`CREATE TABLE IF NOT EXISTS pending_signups (
      email TEXT PRIMARY KEY, data TEXT NOT NULL, expires_at INTEGER NOT NULL)`).run();
    const code = String(crypto.getRandomValues(new Uint32Array(1))[0] % 1000000).padStart(6, "0");
    const pending = { name, email, passwordHash: await hashPassword(String(body.password)),
      codeHash: await sha256(email + ":" + code), attempts: 0, createdAt: now() };
    await env.DB.prepare("INSERT OR REPLACE INTO pending_signups (email, data, expires_at) VALUES (?, ?, ?)")
      .bind(email, JSON.stringify(pending), now() + 15 * 60000).run();
    const sent = await sendEmail(env, email, "Your SnipLink verification code",
      `<div style="font-family:system-ui,sans-serif;max-width:480px;margin:auto">` +
      `<h2>Verify your email</h2><p>Hi ${name},</p>` +
      `<p>Your SnipLink verification code is:</p>` +
      `<p style="font-size:34px;font-weight:800;letter-spacing:8px;color:#1b4f72">${code}</p>` +
      `<p>Enter it on the sign-up page to create your account. It expires in 15 minutes.</p>` +
      `<p>If you didn't request this, ignore this email.</p></div>`);
    if (!sent && env.ALLOW_DEV_VERIFICATION_CODE !== "1") {
      await env.DB.prepare("DELETE FROM pending_signups WHERE email = ?").bind(email).run();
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
    const row = await env.DB.prepare("SELECT data, expires_at FROM pending_signups WHERE email = ?")
      .bind(email).first().catch(() => null);
    if (!row) return fail(400, "No pending sign-up for this email. Start again.");
    const pending = JSON.parse(row.data);
    const code = String(crypto.getRandomValues(new Uint32Array(1))[0] % 1000000).padStart(6, "0");
    pending.codeHash = await sha256(email + ":" + code); pending.attempts = 0;
    await env.DB.prepare("UPDATE pending_signups SET data = ?, expires_at = ? WHERE email = ?")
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
    const row = await env.DB.prepare("SELECT data, expires_at FROM pending_signups WHERE email = ?")
      .bind(email).first().catch(() => null);
    if (!row || row.expires_at < now())
      return fail(400, "This code has expired. Request a new one.");
    const pending = JSON.parse(row.data);
    if (pending.attempts >= 5) {
      await env.DB.prepare("DELETE FROM pending_signups WHERE email = ?").bind(email).run();
      return fail(429, "Too many wrong codes. Start sign-up again.");
    }
    if (!timingSafeEqualStr(await sha256(email + ":" + code), pending.codeHash)) {
      pending.attempts++;
      await env.DB.prepare("UPDATE pending_signups SET data = ? WHERE email = ?")
        .bind(JSON.stringify(pending), email).run();
      return fail(400, "Incorrect code. Check your email and try again.");
    }
    if (await getUserByEmail(env, email))
      return fail(409, "An account with this email already exists. Log in instead.");
    const isAdmin = adminEmail && email === adminEmail;
    const user = { id: id(), name: pending.name, email,
      passwordHash: pending.passwordHash, emailVerified: true,
      role: isAdmin ? "admin" : "user",
      plan: isAdmin ? "premium" : "free", planExpiresAt: null,
      banned: false, apiKeys: [], createdAt: now() };
    await saveUser(env, user);
    await env.DB.prepare("DELETE FROM pending_signups WHERE email = ?").bind(email).run();
    const cookie = await createSession(env, url, user.id);
    return json(201, { user: publicUser(user) }, { "Set-Cookie": cookie });
  }
  if (pathname === "/api/auth/login" && method === "POST") {
    if (rateLimited("login:" + clientIp(request), 20, 900000))
      return fail(429, "Too many login attempts. Try again later.");
    const body = await readBody(request);
    const user = await getUserByEmail(env, body.email);
    if (!user || !(await verifyPassword(String(body.password || ""), user.passwordHash)))
      return fail(401, "Wrong email or password.");
    if (user.banned) return fail(403, "This account has been banned.");
    const cookie = await createSession(env, url, user.id);
    return json(200, { user: publicUser(user) }, { "Set-Cookie": cookie });
  }
  if (pathname === "/api/auth/logout" && method === "POST") {
    const token = parseCookies(request).sniplink_session;
    if (token) await env.DB.prepare("DELETE FROM sessions WHERE token_hash = ?")
      .bind(await sha256(token)).run();
    return json(200, { ok: true }, { "Set-Cookie": sessionCookie(url, "", 0) });
  }
  if (pathname === "/api/me" && method === "GET") {
    return json(200, { user: publicUser(await currentUser(env, request)) });
  }
  if (pathname === "/api/auth/forgot" && method === "POST") {
    if (rateLimited("forgot:" + clientIp(request), 10, 3600000))
      return fail(429, "Too many requests. Try again later.");
    const body = await readBody(request);
    const user = await getUserByEmail(env, body.email);
    let devResetUrl = null;
    if (user && !user.banned) {
      const token = randomHex(32);
      await env.DB.prepare(
        "INSERT OR REPLACE INTO resets (token_hash, user_id, expires_at) VALUES (?, ?, ?)")
        .bind(await sha256(token), user.id, now() + 3600000).run();
      const resetUrl = `${originOf(env, url)}/#/reset?token=${token}`;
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
    const record = await env.DB.prepare(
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
    await env.DB.prepare("DELETE FROM resets WHERE token_hash = ?").bind(tokenHash).run();
    await env.DB.prepare("DELETE FROM sessions WHERE user_id = ?").bind(user.id).run();
    return json(200, { ok: true });
  }

  // ----- guest shorten -----
  if (pathname === "/api/guest/shorten" && method === "POST") {
    if (rateLimited("guest:" + clientIp(request), 20, 86400000))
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

  if (pathname === "/api/links" && method === "POST") {
    const denied = requireUser(); if (denied) return denied;
    const link = await createLink(env, user, await readBody(request));
    return json(201, { link: publicLink(env, url, link) });
  }
  if (pathname === "/api/bulk" && method === "POST") {
    const denied = requireUser(); if (denied) return denied;
    premiumOnly(user, "Bulk shortening");
    const body = await readBody(request);
    const urls = Array.isArray(body.urls) ? body.urls.slice(0, 100) : [];
    if (!urls.length) return fail(400, "Send a list of URLs.");
    const created = [], errors = [];
    for (const u of urls) {
      try { created.push(publicLink(env, url, await createLink(env, user, { url: u }))); }
      catch (e) { errors.push({ url: u, error: e.message }); }
    }
    return json(201, { links: created, errors });
  }
  if (pathname === "/api/my/links" && method === "GET") {
    const denied = requireUser(); if (denied) return denied;
    const mine = (await allLinks(env))
      .filter((l) => l.ownerId === user.id)
      .sort((a, b) => b.createdAt - a.createdAt)
      .map((l) => publicLink(env, url, l));
    return json(200, { links: mine, plan: publicUser(user).plan });
  }
  const myLink = pathname.match(/^\/api\/my\/links\/([a-z0-9_-]+)(\/stats)?$/i);
  if (myLink) {
    const denied = requireUser(); if (denied) return denied;
    const link = await getLink(env, myLink[1].toLowerCase());
    if (!link || (link.ownerId !== user.id && user.role !== "admin"))
      return fail(404, "Link not found.");
    if (myLink[2] && method === "GET")
      return json(200, summarise(link, isPremium(user)));
    if (method === "DELETE") {
      await deleteLink(env, link.alias);
      return json(200, { deleted: link.alias });
    }
    if (method === "PATCH") {
      premiumOnly(user, "Link editing");
      await applyLinkEdit(link, await readBody(request));
      await saveLink(env, link);
      return json(200, { link: publicLink(env, url, link) });
    }
  }

  // ----- QR codes (premium) -----
  const qrMatch = pathname.match(/^\/api\/qr\/([a-z0-9_-]+)$/i);
  if (qrMatch && method === "GET") {
    const denied = requireUser(); if (denied) return denied;
    premiumOnly(user, "QR codes");
    const link = await getLink(env, qrMatch[1].toLowerCase());
    if (!link) return fail(404, "Link not found.");
    return redirect("https://api.qrserver.com/v1/create-qr-code/?size=320x320&data=" +
      encodeURIComponent(`${originOf(env, url)}/${link.alias}`));
  }

  // ----- API keys (premium) -----
  if (pathname === "/api/api-keys" && method === "GET") {
    const denied = requireUser(); if (denied) return denied;
    return json(200, { keys: (user.apiKeys || [])
      .map((k) => ({ id: k.id, label: k.label, createdAt: k.createdAt })) });
  }
  if (pathname === "/api/api-keys" && method === "POST") {
    const denied = requireUser(); if (denied) return denied;
    premiumOnly(user, "API access");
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

  // ----- checkout -----
  if (pathname === "/api/checkout" && method === "POST") {
    const denied = requireUser(); if (denied) return denied;
    const body = await readBody(request);
    const plan = body.plan === "yearly" ? "yearly" : "monthly";
    const checkoutUrl = body.provider === "paystack"
      ? await paystackCheckout(env, url, user, plan)
      : await stripeCheckout(env, url, user, plan);
    return json(200, { checkoutUrl });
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
        await activatePremium(env, buyer, s.metadata.plan || "monthly", "stripe", s.id);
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
        await activatePremium(env, buyer, d.metadata.plan || "monthly", "paystack", d.reference);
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
        premiumUsers: users.filter(isPremium).length,
        bannedUsers: users.filter((u) => u.banned).length,
        links: links.length,
        bannedLinks: links.filter((l) => l.banned).length,
        totalClicks: links.reduce((s, l) => s + (l.clicks || 0), 0),
        revenue: payments.reduce((s, p) => s + (p.amount || 0), 0),
        payments: payments.slice(-20).reverse(),
      });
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
      /^\/api\/admin\/users\/([\w-]+)\/(ban|unban|grant-premium|revoke-premium)$/);
    if (adminUser && method === "POST") {
      const target = await getUserById(env, adminUser[1]);
      if (!target) return fail(404, "User not found.");
      if (target.role === "admin" && adminUser[2] === "ban")
        return fail(400, "You can't ban an admin.");
      if (adminUser[2] === "ban") {
        target.banned = true;
        await env.DB.prepare("DELETE FROM sessions WHERE user_id = ?")
          .bind(target.id).run();
      }
      if (adminUser[2] === "unban") target.banned = false;
      if (adminUser[2] === "grant-premium") {
        target.plan = "premium";
        target.planExpiresAt = Math.max(now(), target.planExpiresAt || 0) + 30 * 86400000;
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
      await applyLinkEdit(link, body);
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
    if (!link || (link.ownerId !== user.id && user.role !== "admin"))
      return fail(404, "Link not found.");
    return json(200, summarise(link, isPremium(user)));
  }
  if (pathname.startsWith("/api/")) return fail(404, "Unknown endpoint.");

  // ----- blog + static assets -----
  if (method === "GET" || method === "HEAD") {
    const blog = await blogAsset(env, request, url, pathname);
    if (blog) return blog;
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
      if (link.expiresAt && now() > link.expiresAt)
        return json(410, { error: "This link has expired." });
      if (link.clickLimit && (link.clicks || 0) >= link.clickLimit)
        return json(410, { error: "This link has reached its click limit." });
      if (link.passwordHash)
        return new Response(passwordPage(alias), { status: 200,
          headers: { "Content-Type": "text/html; charset=utf-8" } });
      const geo = await resolveGeo(env, request);
      const destination = resolveDestination(link, geo);
      await recordClick(env, request, url, link, geo, destination);
      return redirect(destination.url);
    }
  }
  const unlock = pathname.match(/^\/([a-z0-9_-]+)\/unlock$/i);
  if (unlock && method === "POST") {
    const target = await getLink(env, unlock[1].toLowerCase());
    if (!target || !target.passwordHash) return fail(404, "Link not found.");
    const body = await readBody(request);
    if (!(await verifyPassword(String(body.password || ""), target.passwordHash)))
      return fail(401, "Wrong password.");
    const geo = await resolveGeo(env, request);
    const destination = resolveDestination(target, geo);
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
  async fetch(request, env) {
    try {
      return await handle(request, env);
    } catch (err) {
      return fail(err.status || 400, err.message || "Bad request");
    }
  },
};
