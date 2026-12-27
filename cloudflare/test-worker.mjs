// Node test harness for worker.js with in-memory mock D1 + ASSETS.
import assert from "node:assert";
import crypto from "node:crypto";
import worker from "./worker.js";

// ---- mock D1: supports the SQL patterns worker.js uses ----
function mockD1() {
  const tables = { users: new Map(), links: new Map(), sessions: new Map(),
    resets: new Map(), payments: new Map(), pending_signups: new Map(),
    abuse_reports: new Map(), custom_domains: new Map(),
    two_factor_challenges: new Map() };
  const pk = { users: "id", links: "alias", sessions: "token_hash",
    resets: "token_hash", payments: "id", pending_signups: "email",
    abuse_reports: "id", custom_domains: "domain",
    two_factor_challenges: "token_hash" };
  function run(sql, params) {
    if (/^CREATE TABLE/i.test(sql.trim())) return { rows: [] };
    let u = sql.match(/UPDATE (\w+) SET (.+?) WHERE (\w+) = \?/i);
    if (u) {
      const cols = u[2].split(",").map((s) => s.trim().split("=")[0].trim());
      for (const r of tables[u[1]].values())
        if (r[u[3]] === params[params.length - 1])
          cols.forEach((c, i) => { r[c] = params[i]; });
      return { rows: [] };
    }
    let m = sql.match(/INSERT OR REPLACE INTO (\w+) \(([^)]+)\) VALUES/i);
    if (m) {
      const cols = m[2].split(",").map((s) => s.trim());
      const row = Object.fromEntries(cols.map((c, i) => [c, params[i]]));
      tables[m[1]].set(row[pk[m[1]]], row);
      return { rows: [] };
    }
    m = sql.match(/SELECT (.+?) FROM (\w+)(?: WHERE (\w+) = \?)?/i);
    if (m) {
      const cols = m[1].split(",").map((s) => s.trim());
      let rows = [...tables[m[2]].values()];
      if (m[3]) rows = rows.filter((r) => r[m[3]] === params[0]);
      return { rows: rows.map((r) =>
        Object.fromEntries(cols.map((c) => [c, r[c]]))) };
    }
    m = sql.match(/DELETE FROM (\w+) WHERE (\w+) = \?/i);
    if (m) {
      for (const [k, r] of tables[m[1]])
        if (r[m[2]] === params[0]) tables[m[1]].delete(k);
      return { rows: [] };
    }
    throw new Error("mockD1: unsupported SQL: " + sql);
  }
  const db = {
    // D1 Sessions API: worker pins reads to primary; record the mode.
    withSession(mode) { db.sessionModes.push(mode); return db; },
    sessionModes: [],
    prepare(sql) {
      return {
        _params: [],
        bind(...p) { this._params = p; return this; },
        async first() { return run(sql, this._params).rows[0] ?? null; },
        async all() { return { results: run(sql, this._params).rows }; },
        async run() { run(sql, this._params); return { success: true }; },
      };
    },
  };
  db.tables = tables; // exposed for seeding legacy rows in tests
  return db;
}
const ASSET_FILES = new Set(["/index.html", "/app.js", "/styles.css",
  "/privacy.html", "/terms.html", "/refund.html", "/abuse.html", "/404.html", "/logo.svg", "/robots.txt",
  "/sitemap.xml", "/blog/index.html", "/blog/sitemap.xml", "/blog/robots.txt",
  "/blog/geo-redirects-guide.html", "/blog/img/geo-redirects-guide.png"]);
const mockAssets = {
  async fetch(req) {
    const path = new URL(req.url).pathname;
    if (!ASSET_FILES.has(path)) return new Response("nope", { status: 404 });
    return new Response(req.method === "HEAD" ? null : `asset:${path}`,
      { status: 200, headers: { "Content-Type": "text/html" } });
  },
};
const env = { DB: mockD1(), ASSETS: mockAssets,
  BASE_URL: "https://sniplink.xyz", ADMIN_EMAIL: "admin@example.com",
  ALLOW_DEV_RESET_LINK: "1", ALLOW_DEV_VERIFICATION_CODE: "1",
  DISABLE_EXTERNAL_SAFETY_CHECKS: "1" };

let cookie = "";
async function call(method, path, { body, headers = {}, cf, host } = {}) {
  const req = new Request(`https://${host || "sniplink.xyz"}${path}`, {
    method, redirect: "manual",
    headers: { "Content-Type": "application/json",
      ...(cookie ? { Cookie: cookie } : {}), ...headers },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (cf) Object.defineProperty(req, "cf", { value: cf });
  const res = await worker.fetch(req, env);
  const setCookie = res.headers.get("set-cookie");
  if (setCookie && setCookie.includes("sniplink_session=") &&
      !setCookie.startsWith("sniplink_session=;"))
    cookie = setCookie.split(";")[0];
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* html */ }
  return { status: res.status, json, text, headers: res.headers };
}


function totpNow(secret, drift = 0) {
  const B32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  let bits = 0, val = 0; const bytes = [];
  for (const ch of secret) { val = (val << 5) | B32.indexOf(ch); bits += 5;
    if (bits >= 8) { bytes.push((val >>> (bits - 8)) & 255); bits -= 8; } }
  const counter = Math.floor(Date.now() / 30000) + drift;
  const msg = Buffer.alloc(8); msg.writeBigUInt64BE(BigInt(counter));
  const digest = crypto.createHmac("sha1", Buffer.from(bytes)).update(msg).digest();
  const o = digest[digest.length - 1] & 15;
  const bin = ((digest[o] & 127) << 24) | ((digest[o + 1] & 255) << 16) |
    ((digest[o + 2] & 255) << 8) | (digest[o + 3] & 255);
  return String(bin % 1000000).padStart(6, "0");
}
const wrongTotp = (secret) => ["000000","111111","222222","333333","444444"]
  .find((c) => ![-1,0,1].some((d) => totpNow(secret, d) === c));

let passed = 0;
const ok = (name) => { passed++; console.log("  ✓", name); };
async function registerVerified(name, email, password) {
  const start = await call("POST", "/api/auth/register/start", { body: { name, email, password } });
  assert.equal(start.status, 200);
  assert.equal(start.json.verificationRequired, true);
  assert.match(start.json.devCode, /^\d{6}$/);
  const wrong = await call("POST", "/api/auth/register/verify",
    { body: { email, code: start.json.devCode === "000000" ? "111111" : "000000" } });
  assert.equal(wrong.status, 400);
  return call("POST", "/api/auth/register/verify", { body: { email, code: start.json.devCode } });
}

try {
  // health + plans
  let r = await call("GET", "/health");
  assert.equal(r.status, 200); assert.equal(r.json.ok, true); ok("health");
  r = await call("GET", "/api/plans");
assert.equal(r.json.pro.prices.monthly.usd, 7);
  assert.equal(r.json.pro.prices.yearly.usd, 70);
  assert.equal(r.json.pro.linkLimitPerMonth, 500);
  assert.equal(r.json.business.prices.monthly.usd, 19);
  assert.equal(r.json.business.prices.yearly.usd, 190);
  assert.equal(r.json.enterprise.custom, true);
  assert.ok(!JSON.stringify(r.json).toLowerCase().includes("ngn"));
  assert.equal(r.json.free.linkLimitPerMonth, 25);
  assert.equal(r.json.providers.google, false); ok("plans");

  // www -> apex, blog host, static, HEAD
  r = await call("GET", "/x", { host: "www.sniplink.xyz" });
  assert.equal(r.status, 301);
  assert.equal(r.headers.get("location"), "https://sniplink.xyz/x"); ok("www redirect");
  r = await call("GET", "/", { host: "blog.sniplink.xyz" });
  assert.match(r.text, /asset:\/blog\/index\.html/); ok("blog host index");
  r = await call("GET", "/geo-redirects-guide", { host: "blog.sniplink.xyz" });
  assert.match(r.text, /geo-redirects-guide\.html/); ok("blog article");
  r = await call("HEAD", "/sitemap.xml");
  assert.equal(r.status, 200); ok("HEAD sitemap");

  // guest shorten + redirect with cf geo
  cookie = "";
  r = await call("POST", "/api/guest/shorten", { body: { url: "example.com/guest" } });
  assert.equal(r.status, 201);
  const guestAlias = r.json.link.alias;
  r = await call("GET", "/" + guestAlias,
    { cf: { country: "NG", region: "Lagos", city: "Ikeja", continent: "AF" } });
  assert.equal(r.status, 302);
  assert.equal(r.headers.get("location"), "https://example.com/guest");
  ok("guest shorten + redirect");

  // register free + premium gate
  cookie = "";
  r = await registerVerified("Free User", "free@example.com", "password123");
  assert.equal(r.status, 201); assert.equal(r.json.user.plan, "free");
  const freeId = r.json.user.id; ok("register free");
  r = await call("POST", "/api/links",
    { body: { url: "https://example.com/a", alias: "custom1" } });
  assert.equal(r.status, 402); assert.equal(r.json.requiredPlan, "pro"); ok("pro gate 402 (custom alias)");
  r = await call("POST", "/api/links", { body: { url: "https://example.com/free1" } });
  assert.equal(r.status, 201); ok("free shorten");

  // admin register + grant premium
  cookie = "";
  r = await registerVerified("Admin", "admin@example.com", "adminpass123");
  assert.equal(r.json.user.role, "admin");
  assert.equal(r.json.user.plan, "business"); ok("admin register");
  r = await call("GET", "/api/admin/overview");
  assert.equal(r.status, 200); assert.ok(r.json.users >= 2); ok("admin overview");
  r = await call("POST", `/api/admin/users/${freeId}/grant-premium`);
  assert.equal(r.json.user.plan, "business"); ok("legacy grant-premium = business");

  // free user (now premium) creates geo link
  cookie = "";
  r = await call("POST", "/api/auth/login",
    { body: { email: "free@example.com", password: "password123" } });
  assert.equal(r.status, 200); assert.equal(r.json.user.plan, "business");
  ok("login");
  r = await call("POST", "/api/links", { body: {
    url: "https://example.com/global", alias: "promo", title: "Promo",
    geoRedirects: { NG: "https://example.com/nigeria",
      "NG/Lagos": "https://example.com/lagos",
      GH: "https://example.com/ghana" } } });
  assert.equal(r.status, 201); ok("create geo link");
  r = await call("GET", "/promo?utm_campaign=launch", {
    cf: { country: "NG", region: "Lagos", city: "Ikeja", continent: "AF" },
    headers: { Referer: "https://www.instagram.com/p/x/",
      "User-Agent": "Mozilla/5.0 (iPhone) Safari",
      "cf-connecting-ip": "1.2.3.4" } });
  assert.equal(r.headers.get("location"), "https://example.com/lagos");
  r = await call("GET", "/promo", { cf: { country: "GH", continent: "AF" } });
  assert.equal(r.headers.get("location"), "https://example.com/ghana");
  ok("geo redirect NG/Lagos vs GH");

  // stats
  r = await call("GET", "/api/my/links/promo/stats");
  assert.equal(r.json.clicks, 2);
  assert.equal(r.json.byCountry[0].value, "NG");
  assert.equal(r.json.byReferrer[0].value, "www.instagram.com");
  assert.ok(!JSON.stringify(r.json).includes("1.2.3.4")); ok("stats (no raw IP)");

  // edit geo via PATCH
  r = await call("PATCH", "/api/my/links/promo", { body: {
    geoRedirects: [{ country: "ZA", url: "https://example.com/south-africa" }] } });
  assert.equal(r.status, 200);
  assert.equal(r.json.link.geoRedirects.length, 1);
  r = await call("GET", "/promo", { cf: { country: "ZA", continent: "AF" } });
  assert.equal(r.headers.get("location"), "https://example.com/south-africa");
  r = await call("GET", "/promo", { cf: { country: "NG", continent: "AF" } });
  assert.equal(r.headers.get("location"), "https://example.com/global");
  ok("edit geo via PATCH");

  // password link + unlock
  r = await call("POST", "/api/links",
    { body: { url: "https://example.com/secret", alias: "secret1", password: "open123" } });
  assert.equal(r.status, 201);
  r = await call("GET", "/secret1");
  assert.match(r.text, /Password required/);
  r = await call("POST", "/secret1/unlock", { body: { password: "nope" } });
  assert.equal(r.status, 401);
  r = await call("POST", "/secret1/unlock", { body: { password: "open123" } });
  assert.equal(r.json.url, "https://example.com/secret"); ok("password link unlock");

  // bulk
  r = await call("POST", "/api/bulk",
    { body: { urls: ["https://example.com/b1", "https://example.com/b2"] } });
  assert.equal(r.status, 201); assert.equal(r.json.links.length, 2); ok("bulk");

  // API key shorten
  r = await call("POST", "/api/api-keys", { body: { label: "test" } });
  assert.equal(r.status, 201);
  const apiKey = r.json.key;
  cookie = "";
  r = await call("POST", "/api/shorten",
    { body: { url: "https://example.com/via-api" },
      headers: { "x-api-key": apiKey } });
  assert.equal(r.status, 201); assert.ok(r.json.shortUrl.includes(r.json.alias));
  ok("API key shorten (legacy route)");

  // forgot / reset
  r = await call("POST", "/api/auth/forgot", { body: { email: "free@example.com" } });
  assert.equal(r.status, 200); assert.ok(r.json.devResetUrl);
  const token = new URL(r.json.devResetUrl.replace("#/", "")).searchParams.get("token") ||
    r.json.devResetUrl.split("token=")[1];
  r = await call("POST", "/api/auth/reset",
    { body: { token, password: "newpassword456" } });
  assert.equal(r.status, 200);
  cookie = "";
  r = await call("POST", "/api/auth/login",
    { body: { email: "free@example.com", password: "newpassword456" } });
  assert.equal(r.status, 200); ok("forgot/reset flow");

  // admin detail / edit / rename / ban / delete link
  cookie = "";
  await call("POST", "/api/auth/login",
    { body: { email: "admin@example.com", password: "adminpass123" } });
  r = await call("GET", "/api/admin/links/promo");
  assert.equal(r.status, 200);
  assert.equal(r.json.link.ownerEmail, "free@example.com");
  assert.ok(r.json.stats.clicks >= 4); ok("admin link detail + stats");
  r = await call("PATCH", "/api/admin/links/promo", { body: {
    url: "https://example.com/edited", title: "Edited by admin",
    newAlias: "promo-edited" } });
  assert.equal(r.json.link.alias, "promo-edited");
  r = await call("GET", "/promo-edited", { cf: { country: "US" } });
  assert.equal(r.headers.get("location"), "https://example.com/edited");
  ok("admin edit + rename");
  r = await call("POST", "/api/admin/links/promo-edited/ban");
  assert.equal(r.json.link.banned, true);
  r = await call("GET", "/promo-edited");
  assert.equal(r.status, 403);
  await call("POST", "/api/admin/links/promo-edited/unban"); ok("admin ban/unban link");
  r = await call("DELETE", "/api/admin/links/promo-edited");
  assert.equal(r.json.deleted, "promo-edited");
  r = await call("GET", "/promo-edited");
  assert.equal(r.status, 404); ok("admin delete link");

  // non-admin blocked from admin
  cookie = "";
  await registerVerified("Other", "other@example.com", "password123");
  r = await call("GET", "/api/admin/users");
  assert.equal(r.status, 403); ok("non-admin blocked");


  // real paths, trust pages, abuse report
  r = await call("GET", "/pricing");
  assert.match(r.text, /asset:\/index\.html/); ok("real path /pricing serves SPA");
  r = await call("GET", "/features");
  assert.match(r.text, /asset:\/index\.html/); ok("real path /features serves SPA");
  r = await call("GET", "/refund");
  assert.match(r.text, /asset:\/refund\.html/); ok("refund page");
  r = await call("GET", "/report-abuse");
  assert.match(r.text, /asset:\/abuse\.html/); ok("report abuse page");
  cookie = "";
  r = await call("POST", "/api/report-abuse",
    { body: { url: "https://sniplink.xyz/bad", reason: "phishing", details: "fake login" } });
  assert.equal(r.status, 201); assert.ok(r.json.id); ok("abuse report stored");

  // safety: private IP, shortener loop, credentials blocked
  r = await call("POST", "/api/guest/shorten", { body: { url: "http://127.0.0.1/admin" } });
  assert.equal(r.status, 400); ok("private destination blocked");
  r = await call("POST", "/api/guest/shorten", { body: { url: "https://bit.ly/abc" } });
  assert.equal(r.status, 400); ok("shortener loop blocked");
  r = await call("POST", "/api/guest/shorten", { body: { url: "https://user:pass@example.com/" } });
  assert.equal(r.status, 400); ok("credential URL blocked");

  // premium: device redirects, A/B, in-app, domains, bio (free user was granted premium)
  await call("POST", "/api/auth/login",
    { body: { email: "free@example.com", password: "newpassword456" } });
  r = await call("POST", "/api/links", { body: {
    url: "https://example.com/desktop", alias: "device1",
    deviceRedirects: { android: "https://example.com/android",
      ios: "https://example.com/ios" },
    openInBrowser: true } });
  assert.equal(r.status, 201); ok("create device link");
  r = await call("GET", "/device1",
    { headers: { "User-Agent": "Mozilla/5.0 (Linux; Android 14) Chrome" } });
  assert.equal(r.headers.get("location"), "https://example.com/android");
  r = await call("GET", "/device1",
    { headers: { "User-Agent": "Mozilla/5.0 (iPhone) Safari" } });
  assert.equal(r.headers.get("location"), "https://example.com/ios");
  ok("device redirects android/ios");
  r = await call("GET", "/device1",
    { headers: { "User-Agent": "Mozilla/5.0 (iPhone) Instagram 300.0" } });
  assert.equal(r.status, 200);
  assert.match(r.text, /Open in your browser/); ok("in-app interstitial");
  r = await call("POST", "/api/links", { body: {
    url: "https://example.com/a", alias: "abtest1",
    abVariantUrl: "https://example.com/b", abWeight: 100 } });
  assert.equal(r.status, 201);
  r = await call("GET", "/abtest1");
  assert.equal(r.headers.get("location"), "https://example.com/b");
  r = await call("GET", "/api/my/links/abtest1/stats");
  assert.equal(r.json.byVariant[0].value, "B"); ok("A/B rotation to B + variant stats");
  r = await call("POST", "/api/domains", { body: { domain: "go.brand.example" } });
  assert.equal(r.status, 201);
  assert.match(r.json.instructions.txt.value, /^sniplink-verify=/);
  assert.equal(r.json.domain.verified, false); ok("custom domain add + TXT token");
  r = await call("POST", "/api/links", { body: {
    url: "https://example.com/x", alias: "domlink", customDomain: "go.brand.example" } });
  assert.equal(r.status, 400); ok("unverified custom domain rejected for links");
  r = await call("POST", "/api/bio", { body: { username: "freecreator",
    bioTitle: "Free Creator", bioText: "Links", bioLinks: ["device1", "abtest1"] } });
  assert.equal(r.status, 200); assert.match(r.json.bioUrl, /\/bio\/freecreator/);
  cookie = "";
  r = await call("GET", "/bio/freecreator");
  assert.equal(r.status, 200);
  assert.match(r.text, /Free Creator/);
  assert.match(r.text, /device1/); ok("public bio page");
  // admin sees abuse reports
  await call("POST", "/api/auth/login",
    { body: { email: "admin@example.com", password: "adminpass123" } });
  r = await call("GET", "/api/admin/abuse-reports");
  assert.equal(r.status, 200);
  assert.ok(r.json.reports.some((x) => x.reason === "phishing"));
  ok("admin abuse reports");


  // ---- 4-tier: Pro gating, UTM/CSV/QR, Business scheduling + team ----
  r = await call("GET", "/api/admin/users");
  const otherU = r.json.users.find((u) => u.email === "other@example.com");
  r = await call("POST", `/api/admin/users/${otherU.id}/grant-plan`, { body: { plan: "pro" } });
  assert.equal(r.json.user.plan, "pro"); ok("admin grant pro");
  cookie = "";
  await call("POST", "/api/auth/login", { body: { email: "other@example.com", password: "password123" } });
  r = await call("POST", "/api/links", { body: { url: "https://example.com/pro", alias: "prolink" } });
  assert.equal(r.status, 201); ok("pro custom alias");
  r = await call("POST", "/api/links", { body: { url: "https://example.com/x", geoRedirects: { NG: "https://example.com/ng" } } });
  assert.equal(r.status, 402); assert.equal(r.json.requiredPlan, "business"); ok("pro blocked from geo (business)");
  r = await call("POST", "/api/utm/build", { body: { url: "https://example.com/l", source: "instagram", medium: "social", campaign: "launch" } });
  assert.equal(r.status, 200); assert.match(r.json.url, /utm_source=instagram/); ok("UTM builder pro");
  r = await call("GET", "/api/export/links.csv");
  assert.equal(r.status, 200); assert.match(r.text, /prolink/); ok("CSV export pro");
  r = await call("GET", "/api/qr/prolink?color=075985&size=512");
  assert.equal(r.status, 302); assert.match(r.headers.get("location"), /color=075985/); ok("QR customisation pro");
  r = await call("POST", "/api/checkout", { body: { plan: "enterprise", period: "monthly", provider: "stripe" } });
  assert.equal(r.status, 400); assert.match(r.json.error, /support@sniplink\.xyz/); ok("enterprise checkout = contact");
  r = await call("POST", "/api/checkout", { body: { plan: "pro", period: "monthly", provider: "paystack" } });
  assert.equal(r.status, 400); ok("paystack/NGN checkout not surfaced");
  // upgrade Other to Business: scheduling + team invite
  cookie = "";
  await call("POST", "/api/auth/login", { body: { email: "admin@example.com", password: "adminpass123" } });
  r = await call("POST", `/api/admin/users/${otherU.id}/grant-plan`, { body: { plan: "business" } });
  assert.equal(r.json.user.plan, "business"); ok("admin grant business");
  cookie = "";
  await call("POST", "/api/auth/login", { body: { email: "other@example.com", password: "password123" } });
  r = await call("POST", "/api/links", { body: { url: "https://example.com/later", alias: "later1", activateAt: Date.now() + 3600000 } });
  assert.equal(r.status, 201); ok("business scheduling create");
  r = await call("GET", "/later1");
  assert.equal(r.status, 200); assert.match(r.text, /scheduled|not yet/i); ok("scheduled link not live yet");
  r = await registerVerified("Mate", "mate@example.com", "password123");
  cookie = "";
  await call("POST", "/api/auth/login", { body: { email: "other@example.com", password: "password123" } });
  r = await call("POST", "/api/team/invite", { body: { email: "mate@example.com", role: "member" } });
  assert.ok([200, 201].includes(r.status), JSON.stringify(r.json)); ok("team invite");
  cookie = "";
  await call("POST", "/api/auth/login", { body: { email: "mate@example.com", password: "password123" } });
  r = await call("GET", "/api/my/links");
  assert.ok(JSON.stringify(r.json).includes("prolink")); ok("team member sees workspace links");


  // ---- 2FA (TOTP + backup codes) + suspicious-login alert ----
  // currently logged in as mate@example.com
  r = await call("GET", "/api/account/2fa");
  assert.equal(r.status, 200); assert.equal(r.json.enabled, false);
  assert.ok(r.json.lastLogin && r.json.lastLogin.at); ok("2fa status + lastLogin");
  r = await call("POST", "/api/account/2fa/setup", { body: {} });
  assert.equal(r.status, 200);
  assert.match(r.json.secret, /^[A-Z2-7]{32}$/);
  assert.match(r.json.otpauthUrl, /^otpauth:\/\/totp\/SnipLink%3Amate%40example\.com\?secret=/);
  assert.ok(r.json.manualKey.includes(" ")); ok("2fa setup secret + otpauth");
  const secret = r.json.secret;
  r = await call("POST", "/api/account/2fa/enable", { body: { code: wrongTotp(secret) } });
  assert.equal(r.status, 401); ok("2fa enable wrong code rejected");
  r = await call("POST", "/api/account/2fa/enable", { body: { code: totpNow(secret) } });
  assert.equal(r.status, 200); assert.equal(r.json.enabled, true);
  assert.equal(r.json.backupCodes.length, 8);
  assert.match(r.json.backupCodes[0], /^[A-Z0-9]{4}-[A-Z0-9]{4}$/);
  const backupCode = r.json.backupCodes[0]; ok("2fa enable + 8 backup codes");
  r = await call("POST", "/api/account/2fa/setup", { body: {} });
  assert.equal(r.status, 409); ok("2fa setup while enabled = 409");
  r = await call("GET", "/api/account/2fa");
  assert.equal(r.json.enabled, true); assert.equal(r.json.backupCodesRemaining, 8);
  ok("2fa status enabled");
  cookie = "";
  r = await call("POST", "/api/auth/login",
    { body: { email: "mate@example.com", password: "password123" },
      headers: { "cf-connecting-ip": "203.0.113.10" } });
  assert.equal(r.status, 200); assert.equal(r.json.requires2fa, true);
  assert.ok(r.json.challenge); assert.equal(r.json.user, undefined);
  assert.ok(!(r.headers.get("set-cookie") || "").includes("sniplink_session=") ||
    (r.headers.get("set-cookie") || "").startsWith("sniplink_session=;"));
  ok("password login requires 2fa, no session");
  let challenge = r.json.challenge;
  r = await call("POST", "/api/auth/login/2fa",
    { body: { challenge, code: wrongTotp(secret) },
      headers: { "cf-connecting-ip": "203.0.113.10" } });
  assert.equal(r.status, 401); ok("login 2fa wrong code rejected");
  r = await call("POST", "/api/auth/login/2fa",
    { body: { challenge, code: totpNow(secret) },
      headers: { "cf-connecting-ip": "203.0.113.10" } });
  assert.equal(r.status, 200); assert.equal(r.json.user.email, "mate@example.com");
  assert.equal(r.json.user.twoFactorEnabled, true); ok("login 2fa TOTP completes");
  // backup code works once only
  cookie = "";
  r = await call("POST", "/api/auth/login",
    { body: { email: "mate@example.com", password: "password123" },
      headers: { "cf-connecting-ip": "203.0.113.11" } });
  challenge = r.json.challenge;
  r = await call("POST", "/api/auth/login/2fa",
    { body: { challenge, code: backupCode },
      headers: { "cf-connecting-ip": "203.0.113.11" } });
  assert.equal(r.status, 200); assert.equal(r.json.backupCodesRemaining, 7);
  ok("backup code login, consumed");
  cookie = "";
  r = await call("POST", "/api/auth/login",
    { body: { email: "mate@example.com", password: "password123" },
      headers: { "cf-connecting-ip": "203.0.113.12" } });
  challenge = r.json.challenge;
  r = await call("POST", "/api/auth/login/2fa",
    { body: { challenge, code: backupCode },
      headers: { "cf-connecting-ip": "203.0.113.12" } });
  assert.equal(r.status, 401); ok("backup code reuse rejected");
  // suspicious login: new country + device -> email alert (capture Resend)
  const sentMail = [];
  const realFetch = globalThis.fetch;
  env.RESEND_API_KEY = "test-key";
  globalThis.fetch = async (url, opts) => {
    sentMail.push({ url: String(url), body: JSON.parse(opts.body) });
    return new Response("{}", { status: 200 });
  };
  try {
    cookie = "";
    const suspHeaders = { "cf-connecting-ip": "9.8.7.6",
      "User-Agent": "Mozilla/5.0 (Linux; Android 14) Chrome/120 Mobile Safari" };
    r = await call("POST", "/api/auth/login",
      { body: { email: "mate@example.com", password: "password123" },
        headers: suspHeaders, cf: { country: "GH", city: "Accra" } });
    assert.equal(r.json.requires2fa, true);
    r = await call("POST", "/api/auth/login/2fa",
      { body: { challenge: r.json.challenge, code: totpNow(secret) },
        headers: suspHeaders, cf: { country: "GH", city: "Accra" } });
    assert.equal(r.status, 200);
  } finally { globalThis.fetch = realFetch; delete env.RESEND_API_KEY; }
  const alert = sentMail.find((m) => m.body.subject === "New sign-in to SnipLink");
  assert.ok(alert, "suspicious-login email sent");
  assert.equal(alert.body.to, "mate@example.com");
  assert.match(alert.body.html, /Accra/);
  assert.match(alert.body.html, /Android/);
  assert.match(alert.body.html, /9\.8\.x\.x/);
  assert.ok(!alert.body.html.includes("9.8.7.6"), "raw IP not emailed");
  ok("suspicious-login email (new country/device, masked IP)");
  // disable needs password or code
  r = await call("POST", "/api/account/2fa/disable", { body: { password: "nope-nope" } });
  assert.equal(r.status, 401); ok("2fa disable wrong password rejected");
  r = await call("POST", "/api/account/2fa/disable", { body: { password: "password123" } });
  assert.equal(r.status, 200); assert.equal(r.json.enabled, false);
  ok("2fa disable with password");
  cookie = "";
  r = await call("POST", "/api/auth/login",
    { body: { email: "mate@example.com", password: "password123" },
      headers: { "cf-connecting-ip": "203.0.113.13" } });
  assert.equal(r.status, 200); assert.ok(r.json.user);
  assert.match(r.json.sessionToken, /^[a-f0-9]{64}$/);
  assert.equal(r.json.requires2fa, undefined); ok("login normal after 2fa off");

  // Google fragment-session exchange (iOS Safari cookie persistence):
  // simulate Safari dropping the OAuth-redirect cookie, then exchange token.
  const sessionToken = cookie.split("=")[1];
  assert.match(sessionToken, /^[a-f0-9]{64}$/);
  cookie = "";
  r = await call("POST", "/api/auth/session", { body: { token: "0".repeat(64) } });
  assert.equal(r.status, 401); ok("session exchange invalid token rejected");
  r = await call("POST", "/api/auth/session", { body: { token: "not-a-token" } });
  assert.equal(r.status, 401); ok("session exchange malformed token rejected");
  r = await call("POST", "/api/auth/session", { body: { token: sessionToken } });
  assert.equal(r.status, 200);
  assert.equal(r.json.user.email, "mate@example.com");
  assert.equal(r.json.sessionToken, sessionToken);
  const exchanged = r.headers.get("set-cookie") || "";
  assert.ok(exchanged.includes(`sniplink_session=${sessionToken}`));
  assert.match(exchanged, /HttpOnly; Path=\/; SameSite=Lax; Max-Age=2592000; Secure/);
  ok("session exchange valid token re-sets cookie");
  r = await call("GET", "/api/me");
  assert.equal(r.json.user.email, "mate@example.com");
  assert.match(r.headers.get("set-cookie") || "", /sniplink_session=/);
  assert.equal(r.json.sessionToken, sessionToken);
  ok("/api/me refreshes session cookie");
  // Bearer-token fallback (no cookie at all, as when Safari drops it)
  cookie = "";
  r = await call("GET", "/api/me",
    { headers: { Authorization: `Bearer ${sessionToken}` } });
  assert.equal(r.json.user.email, "mate@example.com");
  assert.ok(!(r.headers.get("set-cookie") || "").includes("sniplink_session="),
    "no cookie refresh on bearer-only request");
  ok("/api/me works with bearer token, no cookie");
  r = await call("GET", "/api/me",
    { headers: { Authorization: `Bearer ${"0".repeat(64)}` } });
  assert.equal(r.json.user, null); ok("invalid bearer token rejected");
  r = await call("POST", "/api/auth/logout",
    { headers: { Authorization: `Bearer ${sessionToken}` } });
  assert.equal(r.status, 200); ok("logout via bearer token");
  r = await call("GET", "/api/me",
    { headers: { Authorization: `Bearer ${sessionToken}` } });
  assert.equal(r.json.user, null);
  ok("bearer logout invalidates session");

  // ---- account password: change + create (Google-only) ----
  cookie = "";
  r = await call("POST", "/api/auth/login",
    { body: { email: "mate@example.com", password: "password123" } });
  assert.equal(r.json.user.hasPassword, true);
  const otherSession = r.json.sessionToken;
  cookie = "";
  r = await call("POST", "/api/auth/login",
    { body: { email: "mate@example.com", password: "password123" } });
  const currentSession = r.json.sessionToken;
  r = await call("POST", "/api/account/password",
    { body: { currentPassword: "wrong-password", newPassword: "brandnewpass1" },
      headers: { Authorization: `Bearer ${currentSession}` } });
  assert.equal(r.status, 401); ok("change password wrong current rejected");
  r = await call("POST", "/api/account/password",
    { body: { currentPassword: "password123", newPassword: "short" },
      headers: { Authorization: `Bearer ${currentSession}` } });
  assert.equal(r.status, 400); ok("change password too short rejected");
  r = await call("POST", "/api/account/password",
    { body: { currentPassword: "password123", newPassword: "brandnewpass1" },
      headers: { Authorization: `Bearer ${currentSession}` } });
  assert.equal(r.status, 200); assert.equal(r.json.hasPassword, true);
  assert.equal(r.json.created, false); ok("change password succeeds");
  cookie = "";
  r = await call("GET", "/api/me",
    { headers: { Authorization: `Bearer ${otherSession}` } });
  assert.equal(r.json.user, null); ok("other session signed out after password change");
  r = await call("GET", "/api/me",
    { headers: { Authorization: `Bearer ${currentSession}` } });
  assert.equal(r.json.user.email, "mate@example.com");
  ok("current session kept after password change");
  cookie = "";
  r = await call("POST", "/api/auth/login",
    { body: { email: "mate@example.com", password: "password123" } });
  assert.equal(r.status, 401); ok("old password no longer works");
  r = await call("POST", "/api/auth/login",
    { body: { email: "mate@example.com", password: "brandnewpass1" } });
  assert.equal(r.status, 200); ok("new password works");
  // API key cannot change password
  cookie = "";
  await call("POST", "/api/auth/login",
    { body: { email: "other@example.com", password: "password123" } });
  r = await call("POST", "/api/api-keys", { body: {} });
  assert.equal(r.status, 201);
  const pwChangeApiKey = r.json.key;
  cookie = "";
  r = await call("POST", "/api/account/password",
    { body: { currentPassword: "password123", newPassword: "brandnewpass1" },
      headers: { "x-api-key": pwChangeApiKey } });
  assert.equal(r.status, 403); ok("API key cannot change password");
  // Google-only user creates a password (stub Google + Resend)
  env.GOOGLE_CLIENT_ID = "test-client"; env.GOOGLE_CLIENT_SECRET = "test-secret";
  env.RESEND_API_KEY = "test-resend";
  const pwMail = [];
  globalThis.fetch = async (url, opts) => {
    const u = String(url);
    if (u.includes("oauth2.googleapis.com/token"))
      return Response.json({ access_token: "tok" });
    if (u.includes("googleapis.com/oauth2/v3/userinfo"))
      return Response.json({ sub: "g-1", email: "googleonly@example.com",
        email_verified: true, name: "Google Only" });
    if (u.includes("api.resend.com")) {
      pwMail.push(JSON.parse(opts.body));
      return new Response("{}", { status: 200 });
    }
    return new Response("{}", { status: 404 });
  };
  try {
    cookie = "";
    r = await call("GET", "/api/auth/google");
    assert.equal(r.status, 302);
    const state = new URL(r.headers.get("location")).searchParams.get("state");
    r = await call("GET",
      `/api/auth/google/callback?code=abc&state=${state}`,
      { headers: { Cookie: `sniplink_oauth_state=${state}` } });
    assert.equal(r.status, 302);
    const gToken = new URLSearchParams(
      new URL(r.headers.get("location")).hash.slice(1)).get("session");
    assert.match(gToken, /^[a-f0-9]{64}$/);
    cookie = "";
    r = await call("GET", "/api/me",
      { headers: { Authorization: `Bearer ${gToken}` } });
    assert.equal(r.json.user.email, "googleonly@example.com");
    assert.equal(r.json.user.hasPassword, false);
    ok("Google-only user hasPassword=false");
    r = await call("POST", "/api/account/password",
      { body: { newPassword: "createdpass123" },
        headers: { Authorization: `Bearer ${gToken}` } });
    assert.equal(r.status, 200); assert.equal(r.json.created, true);
    assert.equal(r.json.hasPassword, true); ok("Google-only user creates password");
    assert.ok(pwMail.some((m) => /password was created/i.test(m.subject)),
      "password-created security email sent");
    ok("password-created security email");
  } finally {
    globalThis.fetch = realFetch;
    delete env.GOOGLE_CLIENT_ID; delete env.GOOGLE_CLIENT_SECRET;
    delete env.RESEND_API_KEY;
  }
  cookie = "";
  r = await call("POST", "/api/auth/login",
    { body: { email: "googleonly@example.com", password: "createdpass123" } });
  assert.equal(r.status, 200); assert.equal(r.json.user.hasPassword, true);
  ok("created password can sign in");

  // ---- delete account + logout (Settings danger zone) ----
cookie = "";
  r = await registerVerified("Delete Me", "del@example.com", "password123");
  assert.equal(r.status, 201);
  const delToken = r.json.sessionToken;
  r = await call("POST", "/api/links",
    { body: { url: "https://example.com/bye" },
      headers: { Authorization: `Bearer ${delToken}` } });
  assert.equal(r.status, 201);
  const delAlias = r.json.link.alias;
  r = await call("POST", "/api/account/delete",
    { body: { confirm: "delete", password: "password123" },
      headers: { Authorization: `Bearer ${delToken}` } });
  assert.equal(r.status, 400); ok("delete account wrong confirm rejected");
  r = await call("POST", "/api/account/delete",
    { body: { confirm: "DELETE", password: "wrong-password" },
      headers: { Authorization: `Bearer ${delToken}` } });
  assert.equal(r.status, 401); ok("delete account wrong password rejected");
  r = await call("POST", "/api/account/delete",
    { body: { confirm: "DELETE", password: "password123" },
      headers: { "x-api-key": pwChangeApiKey } });
  assert.equal(r.status, 403); ok("API key cannot delete account");
  // admin cannot self-delete
cookie = "";
  r = await call("POST", "/api/auth/login",
    { body: { email: "admin@example.com", password: "adminpass123" } });
  assert.equal(r.json.user.role, "admin");
  r = await call("POST", "/api/account/delete",
    { body: { confirm: "DELETE", password: "adminpass123" },
      headers: { Authorization: `Bearer ${r.json.sessionToken}` } });
  assert.equal(r.status, 403); ok("admin self-delete blocked");
  // successful delete + goodbye email + cleanup
  env.RESEND_API_KEY = "test-resend";
  const delMail = [];
  globalThis.fetch = async (url, opts) => {
    if (String(url).includes("api.resend.com")) {
      delMail.push(JSON.parse(opts.body));
      return new Response("{}", { status: 200 });
    }
    return new Response("{}", { status: 404 });
  };
  try {
    r = await call("POST", "/api/account/delete",
      { body: { confirm: "DELETE", password: "password123" },
        headers: { Authorization: `Bearer ${delToken}` } });
  } finally { globalThis.fetch = realFetch; delete env.RESEND_API_KEY; }
  assert.equal(r.status, 200); assert.equal(r.json.deleted, true);
  ok("delete account succeeds");
  assert.ok(delMail.some((m) => /account was deleted/i.test(m.subject) &&
    m.to === "del@example.com"), "goodbye email sent");
  ok("delete account goodbye email");
cookie = "";
  r = await call("GET", "/api/me",
    { headers: { Authorization: `Bearer ${delToken}` } });
  assert.equal(r.json.user, null); ok("deleted user session gone");
  r = await call("POST", "/api/auth/login",
    { body: { email: "del@example.com", password: "password123" } });
  assert.equal(r.status, 401); ok("deleted user cannot sign in");
  r = await call("GET", "/" + delAlias);
  assert.notEqual(r.status, 302); ok("deleted user links gone");
  // Google-only user deletes with typed DELETE only; 2FA user with code
  env.GOOGLE_CLIENT_ID = "test-client"; env.GOOGLE_CLIENT_SECRET = "test-secret";
  globalThis.fetch = async (url, opts) => {
    const u = String(url);
    if (u.includes("oauth2.googleapis.com/token"))
      return Response.json({ access_token: "x" });
    if (u.includes("googleapis.com/oauth2/v3/userinfo"))
      return Response.json({ sub: "g-2", email: "gdel@example.com",
        email_verified: true, name: "G Del" });
    return new Response("{}", { status: 404 });
  };
  try {
cookie = "";
    r = await call("GET", "/api/auth/google");
    const st = new URL(r.headers.get("location")).searchParams.get("state");
    r = await call("GET", `/api/auth/google/callback?code=abc&state=${st}`,
      { headers: { Cookie: `sniplink_oauth_state=${st}` } });
    const gDelToken = new URLSearchParams(
      new URL(r.headers.get("location")).hash.slice(1)).get("session");
cookie = "";
    r = await call("POST", "/api/account/delete",
      { body: { confirm: "DELETE" },
        headers: { Authorization: `Bearer ${gDelToken}` } });
    assert.equal(r.status, 200); ok("Google-only delete with typed DELETE");
  } finally {
    globalThis.fetch = realFetch;
    delete env.GOOGLE_CLIENT_ID; delete env.GOOGLE_CLIENT_SECRET;
  }
cookie = "";
  r = await registerVerified("Two FA Del", "2fadel@example.com", "password123");
  const tfaToken = r.json.sessionToken;
  r = await call("POST", "/api/account/2fa/setup", { body: {},
    headers: { Authorization: `Bearer ${tfaToken}` } });
  const tfaSecret = r.json.secret;
  r = await call("POST", "/api/account/2fa/enable",
    { body: { code: totpNow(tfaSecret) },
      headers: { Authorization: `Bearer ${tfaToken}` } });
  assert.equal(r.status, 200);
  r = await call("POST", "/api/account/delete",
    { body: { confirm: "DELETE", code: wrongTotp(tfaSecret) },
      headers: { Authorization: `Bearer ${tfaToken}` } });
  assert.equal(r.status, 401); ok("delete with wrong 2FA code rejected");
  r = await call("POST", "/api/account/delete",
    { body: { confirm: "DELETE", code: totpNow(tfaSecret) },
      headers: { Authorization: `Bearer ${tfaToken}` } });
  assert.equal(r.status, 200); ok("delete with 2FA code succeeds");

  // aggregate counters: legacy link, 4,290 clicks / 1,000 stored events
  {
    const freeUser = [...env.DB.tables.users.values()]
      .map((row) => JSON.parse(row.data))
      .find((u) => u.email === "free@example.com");
    const ownedRow = [...env.DB.tables.links.values()]
      .find((row) => JSON.parse(row.data).ownerId === freeUser.id);
    const legacy = JSON.parse(ownedRow.data);
    legacy.alias = "legacyagg";
    legacy.url = "https://example.com/legacy";
    legacy.geoRedirects = []; legacy.deviceRedirects = {};
    legacy.abVariantUrl = null;
    legacy.clicks = 4290;
    legacy.createdAt = Date.now() - 2 * 86400000;
    legacy.lastClickAt = Date.now() - 3600000;
    delete legacy.agg;
    legacy.events = Array.from({ length: 1000 }, (_, i) => ({
      at: new Date(Date.now() - 3600000 + i * 1000).toISOString(),
      country: "NG", region: "Lagos", city: "Ikeja", continent: "AF",
      destination: "https://example.com/legacy", matchedRule: "default",
      variant: null, referrer: null, referrerHost: "Direct",
      utmSource: null, utmMedium: null, utmCampaign: null,
      device: "Mobile", browser: "Chrome", os: "Android",
      language: "en", visitor: "v" + (i % 489),
    }));
    env.DB.tables.links.set("legacyagg",
      { alias: "legacyagg", owner_id: legacy.ownerId, data: JSON.stringify(legacy) });
  }
  cookie = "";
  r = await call("POST", "/api/auth/login",
    { body: { email: "free@example.com", password: "newpassword456" } });
  assert.equal(r.status, 200);
  r = await call("GET", "/api/my/links/legacyagg/stats");
  assert.equal(r.json.clicks, 4290);
  assert.equal(r.json.earlierClicks, 3290);
  for (const key of ["byCountry", "byRegion", "byCity", "byContinent",
    "byReferrer", "byUtmSource", "byUtmMedium", "byUtmCampaign",
    "byDestination", "byMatchedRule", "byVariant", "byDevice",
    "byBrowser", "byOs"])
    assert.equal(r.json[key].reduce((a, x) => a + x.clicks, 0), 4290,
      `${key} sums to total clicks`);
  assert.equal(r.json.byReferrer.find((x) => x.value === "Direct").clicks, 1000);
  assert.ok(r.json.byReferrer.some((x) =>
    x.value.startsWith("Earlier clicks") && x.clicks === 3290));
  assert.equal(r.json.clicksByDay.reduce((a, x) => a + x.clicks, 0), 1000);
  assert.equal(r.json.clicksLast7d, 4290);
  assert.equal(r.json.clicksLast24h, 1000);
  assert.equal(r.json.clicksLast24hIsMinimum, true);
  assert.equal(r.json.uniqueVisitors, 489);
  assert.equal(r.json.uniqueVisitorsIsMinimum, true);
  ok("legacy stats backfill: breakdowns sum to 4,290, earlier bucket honest");
  await call("GET", "/legacyagg", { cf: { country: "NG", continent: "AF" } });
  r = await call("GET", "/api/my/links/legacyagg/stats");
  assert.equal(r.json.clicks, 4291);
  assert.equal(r.json.earlierClicks, 3290);
  assert.equal(r.json.byCountry.reduce((a, x) => a + x.clicks, 0), 4291);
  assert.equal(r.json.clicksLast24h, 1001);
  ok("new click on legacy link counted in aggregates");
  // clicks recorded without aggregates fold into the earlier bucket
  {
    const row = env.DB.tables.links.get("legacyagg");
    const data = JSON.parse(row.data);
    data.clicks += 10;
    row.data = JSON.stringify(data);
  }
  r = await call("GET", "/api/my/links/legacyagg/stats");
  assert.equal(r.json.clicks, 4301);
  assert.equal(r.json.earlierClicks, 3300);
  assert.equal(r.json.byCountry.reduce((a, x) => a + x.clicks, 0), 4301);
  ok("unattributed click gap reconciles into earlier bucket");

  // >1,000 live clicks: aggregates stay exact past the event cap
  r = await call("POST", "/api/links",
    { body: { url: "https://example.com/agg", alias: "aggtest" } });
  assert.equal(r.status, 201);
  for (let i = 0; i < 1005; i++)
    await call("GET", "/aggtest", { cf: { country: "NG", continent: "AF" },
      headers: { Referer: "https://www.google.com/" } });
  r = await call("GET", "/api/my/links/aggtest/stats");
  assert.equal(r.json.clicks, 1005);
  assert.equal(r.json.earlierClicks, 0);
  assert.equal(r.json.byCountry[0].clicks, 1005);
  assert.equal(r.json.byReferrer[0].clicks, 1005);
  assert.equal(r.json.clicksLast24h, 1005);
  assert.equal(r.json.clicksLast24hIsMinimum, false);
  assert.equal(r.json.recentClicks.length, 50);
  ok("stats exact past 1,000-event cap (1,005 clicks)");

  assert.ok(env.DB.sessionModes.length > 0);
  assert.ok(env.DB.sessionModes.every((m) => m === "first-primary"));
  ok("all D1 queries pinned to primary (no replica flicker)");

  console.log(`\nAll worker tests passed ✓ (${passed} checks)`);
} catch (err) {
  console.error("\nWORKER TEST FAILED:", err);
  process.exit(1);
}
