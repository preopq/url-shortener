"use strict";
const assert = require("node:assert");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");

process.env.DB_FILE = path.join(
  fs.mkdtempSync(path.join(os.tmpdir(), "sniplink-")), "db.json");
process.env.ADMIN_EMAIL = "admin@example.com";
process.env.ALLOW_DEV_RESET_LINK = "1";
process.env.ALLOW_DEV_VERIFICATION_CODE = "1";
process.env.DISABLE_EXTERNAL_SAFETY_CHECKS = "1";
// Legacy link from before aggregate counters: 4,290 clicks but only the
// latest 1,000 events stored (the reported stats-cap bug).
{
  const events = Array.from({ length: 1000 }, (_, i) => ({
    at: new Date(Date.now() - 3600000 + i * 1000).toISOString(),
    country: "NG", region: "Lagos", city: "Ikeja", continent: "AF",
    destination: "https://example.com/legacy", matchedRule: "default",
    variant: null, referrer: null, referrerHost: "Direct",
    utmSource: null, utmMedium: null, utmCampaign: null,
    device: "Mobile", browser: "Chrome", os: "Android",
    language: "en", visitor: "v" + (i % 489),
  }));
  fs.writeFileSync(process.env.DB_FILE, JSON.stringify({ links: {
    legacyagg: { alias: "legacyagg", url: "https://example.com/legacy",
      title: null, tags: [], geoRedirects: [], deviceRedirects: {},
      clicks: 4290, events, ownerId: null,
      createdAt: Date.now() - 2 * 86400000, lastClickAt: Date.now() - 3600000 },
  } }));
}
const server = require("../server.js");


function totpNow(secret, drift = 0) {
  const B32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  let bits = 0, val = 0; const bytes = [];
  for (const ch of secret) { val = (val << 5) | B32.indexOf(ch); bits += 5;
    if (bits >= 8) { bytes.push((val >>> (bits - 8)) & 255); bits -= 8; } }
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30000) + drift));
  const digest = crypto.createHmac("sha1", Buffer.from(bytes)).update(msg).digest();
  const o = digest[digest.length - 1] & 15;
  const bin = ((digest[o] & 127) << 24) | ((digest[o + 1] & 255) << 16) |
    ((digest[o + 2] & 255) << 8) | (digest[o + 3] & 255);
  return String(bin % 1000000).padStart(6, "0");
}
const wrongTotp = (secret) => ["000000","111111","222222","333333","444444"]
  .find((c) => ![-1,0,1].some((d) => totpNow(secret, d) === c));

let cookie = "";
async function call(base, method, urlPath, body, headers = {}) {
  const res = await fetch(base + urlPath, {
    method, redirect: "manual",
    headers: { "Content-Type": "application/json",
      ...(cookie ? { Cookie: cookie } : {}), ...headers },
    body: body ? JSON.stringify(body) : undefined,
  });
  const setCookie = res.headers.get("set-cookie");
  if (setCookie) cookie = setCookie.split(";")[0];
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* html */ }
  return { status: res.status, json, text, headers: res.headers };
}

async function registerVerified(base, name, email, password) {
  const start = await call(base, "POST", "/api/auth/register/start", { name, email, password });
  assert.equal(start.status, 200);
  assert.equal(start.json.verificationRequired, true);
  assert.match(start.json.devCode, /^\d{6}$/);
  const wrong = await call(base, "POST", "/api/auth/register/verify",
    { email, code: start.json.devCode === "000000" ? "111111" : "000000" });
  assert.equal(wrong.status, 400);
  return call(base, "POST", "/api/auth/register/verify", { email, code: start.json.devCode });
}
(async () => {
  await new Promise((r) => server.listen(0, r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    // landing + plans
    const home = await call(base, "GET", "/");
    assert.equal(home.status, 200);
    assert.match(home.text, /SnipLink/);
    const plans = await call(base, "GET", "/api/plans");
    assert.equal(plans.json.free.price, 0);
    assert.equal(plans.json.free.linkLimitPerMonth, 25);
    assert.equal(plans.json.pro.prices.monthly.usd, 7);
    assert.equal(plans.json.pro.prices.yearly.usd, 70);
    assert.equal(plans.json.pro.linkLimitPerMonth, 500);
    assert.equal(plans.json.business.prices.monthly.usd, 19);
    assert.equal(plans.json.business.prices.yearly.usd, 190);
    assert.equal(plans.json.enterprise.custom, true);
    assert.ok(!JSON.stringify(plans.json).toLowerCase().includes("ngn"));

    // guest shorten works, premium features don't
    const guest = await call(base, "POST", "/api/guest/shorten",
      { url: "example.com/guest-page" });
    assert.equal(guest.status, 201);
    const guestRedirect = await call(base, "GET",
      "/" + guest.json.link.alias);
    assert.equal(guestRedirect.status, 302);
    assert.equal(guestRedirect.headers.get("location"),
      "https://example.com/guest-page");

    // register free user
    cookie = "";
    const reg = await registerVerified(base, "Free User", "free@example.com", "password123");
    assert.equal(reg.status, 201);
    assert.equal(reg.json.user.plan, "free");
    assert.ok(cookie.includes("sniplink_session"));

    const dup = await call(base, "POST", "/api/auth/register",
      { name: "Dup", email: "free@example.com", password: "password123" });
    assert.equal(dup.status, 409);

    // free user: basic shorten OK, premium features blocked
    const basic = await call(base, "POST", "/api/links",
      { url: "https://example.com/basic" });
    assert.equal(basic.status, 201);
    for (const [body, label] of [
      [{ url: "https://example.com/x", alias: "custom1" }, "custom alias"],
      [{ url: "https://example.com/x", geoRedirects: { NG: "https://example.com/ng" } }, "geo"],
      [{ url: "https://example.com/x", password: "secret" }, "password"],
      [{ url: "https://example.com/x", expiresAt: "2030-01-01" }, "expiry"],
    ]) {
      const blocked = await call(base, "POST", "/api/links", body);
      assert.equal(blocked.status, 402, `${label} should be premium-only`);
    }
    const bulkBlocked = await call(base, "POST", "/api/bulk",
      { urls: ["https://example.com/a"] });
    assert.equal(bulkBlocked.status, 402);

    // click + basic stats for free, detailed withheld
    await call(base, "GET", "/" + basic.json.link.alias, null,
      { Referer: "https://www.google.com/", "CF-IPCountry": "NG" });
    const freeStats = await call(base, "GET",
      `/api/my/links/${basic.json.link.alias}/stats`);
    assert.equal(freeStats.json.clicks, 1);
    assert.equal(freeStats.json.byCountry, undefined);

    // login wrong/right, forgot + reset
    cookie = "";
    const wrong = await call(base, "POST", "/api/auth/login",
      { email: "free@example.com", password: "wrong-password" });
    assert.equal(wrong.status, 401);
    const forgot = await call(base, "POST", "/api/auth/forgot",
      { email: "free@example.com" });
    assert.equal(forgot.status, 200);
    assert.ok(forgot.json.devResetUrl, "dev reset link expected");
    const token = new URL(forgot.json.devResetUrl).searchParams.get("token");
    const reset = await call(base, "POST", "/api/auth/reset",
      { token, password: "newpassword456" });
    assert.equal(reset.status, 200);
    const login = await call(base, "POST", "/api/auth/login",
      { email: "free@example.com", password: "newpassword456" });
    assert.equal(login.status, 200);
    const freeUserId = login.json.user.id;

    // admin registers (ADMIN_EMAIL) and grants premium
    cookie = "";
    const admin = await registerVerified(base, "Owner", "admin@example.com", "adminpass123");
    assert.equal(admin.json.user.role, "admin");
    assert.equal(admin.json.user.plan, "business");
    const overview = await call(base, "GET", "/api/admin/overview");
    assert.equal(overview.json.users, 2);
    const grant = await call(base, "POST",
      `/api/admin/users/${freeUserId}/grant-premium`);
    assert.equal(grant.json.user.plan, "business");

    // now premium: custom alias + geo + password + stats
    cookie = "";
    await call(base, "POST", "/api/auth/login",
      { email: "free@example.com", password: "newpassword456" });
    const promo = await call(base, "POST", "/api/links", {
      url: "https://example.com/global", alias: "promo",
      title: "Promo", geoRedirects: {
        NG: "https://example.com/nigeria",
        "NG/Lagos": "https://example.com/lagos",
        GH: "https://example.com/ghana" } });
    assert.equal(promo.status, 201);
    const lagos = await call(base, "GET", "/promo?utm_campaign=launch", null,
      { "CF-IPCountry": "NG", "CF-Region": "Lagos", "CF-IPCity": "Ikeja",
        Referer: "https://www.instagram.com/p/x/",
        "User-Agent": "Mozilla/5.0 (iPhone) Safari" });
    assert.equal(lagos.headers.get("location"), "https://example.com/lagos");
    const ghana = await call(base, "GET", "/promo", null,
      { "CF-IPCountry": "GH" });
    assert.equal(ghana.headers.get("location"), "https://example.com/ghana");
    const stats = await call(base, "GET", "/api/my/links/promo/stats");
    assert.equal(stats.json.clicks, 2);
    assert.equal(stats.json.byCountry[0].value, "NG");
    assert.equal(stats.json.byReferrer[0].value, "www.instagram.com");
    assert.ok(!JSON.stringify(stats.json).includes("127.0.0.1"));

    // editing an existing link's geo redirects
    const geoEdit = await call(base, "PATCH", "/api/my/links/promo", {
      geoRedirects: [{ country: "ZA", url: "https://example.com/south-africa" }] });
    assert.equal(geoEdit.status, 200);
    assert.equal(geoEdit.json.link.geoRedirects.length, 1);
    const zaHit = await call(base, "GET", "/promo", null, { "CF-IPCountry": "ZA" });
    assert.equal(zaHit.headers.get("location"), "https://example.com/south-africa");
    const ngHit = await call(base, "GET", "/promo", null, { "CF-IPCountry": "NG" });
    assert.equal(ngHit.headers.get("location"), "https://example.com/global");
    // restore original geo rules for later admin tests
    await call(base, "PATCH", "/api/my/links/promo", {
      geoRedirects: { NG: "https://example.com/nigeria",
        "NG/Lagos": "https://example.com/lagos",
        GH: "https://example.com/ghana" } });

    // password link + unlock
    const locked = await call(base, "POST", "/api/links",
      { url: "https://example.com/secret", alias: "secret1", password: "open123" });
    assert.equal(locked.status, 201);
    const gate = await call(base, "GET", "/secret1");
    assert.match(gate.text, /Password required/);
    const badUnlock = await call(base, "POST", "/secret1/unlock",
      { password: "nope" });
    assert.equal(badUnlock.status, 401);
    const unlock = await call(base, "POST", "/secret1/unlock",
      { password: "open123" });
    assert.equal(unlock.json.url, "https://example.com/secret");

    // bulk + API key
    const bulk = await call(base, "POST", "/api/bulk",
      { urls: ["https://example.com/one", "https://example.com/two"] });
    assert.equal(bulk.json.links.length, 2);
    const keyRes = await call(base, "POST", "/api/api-keys", { label: "test" });
    assert.ok(keyRes.json.key.startsWith("snip_"));
    cookie = "";
    const viaKey = await call(base, "POST", "/api/links",
      { url: "https://example.com/via-api", alias: "viaapi" },
      { "x-api-key": keyRes.json.key });
    assert.equal(viaKey.status, 201);

    // checkout without provider keys gives a clear error
    await call(base, "POST", "/api/auth/login",
      { email: "free@example.com", password: "newpassword456" });
    const checkout = await call(base, "POST", "/api/checkout",
      { provider: "stripe", plan: "monthly" });
    assert.equal(checkout.status, 400);
assert.match(checkout.json.error, /not configured/);
    const entCheckout = await call(base, "POST", "/api/checkout",
      { provider: "stripe", plan: "enterprise", period: "monthly" });
    assert.equal(entCheckout.status, 400);
    assert.match(entCheckout.json.error, /support@sniplink\.xyz/);
    const ngnCheckout = await call(base, "POST", "/api/checkout",
      { provider: "paystack", plan: "pro", period: "monthly" });
    assert.equal(ngnCheckout.status, 400);

    // admin bans link, then user
    cookie = "";
    await call(base, "POST", "/api/auth/login",
      { email: "admin@example.com", password: "adminpass123" });
    const banLink = await call(base, "POST", "/api/admin/links/promo/ban");
    assert.equal(banLink.json.link.banned, true);
    const bannedHit = await call(base, "GET", "/promo");
    assert.equal(bannedHit.status, 403);
    await call(base, "POST", "/api/admin/links/promo/unban");

    // admin can view any link with full stats and edit it
    const detail = await call(base, "GET", "/api/admin/links/promo");
    assert.equal(detail.status, 200);
    assert.equal(detail.json.link.ownerEmail, "free@example.com");
    assert.ok(detail.json.stats.clicks >= 1);
    assert.ok(Array.isArray(detail.json.stats.byCountry));
    const edited = await call(base, "PATCH", "/api/admin/links/promo",
      { url: "https://example.com/edited", title: "Edited by admin",
        newAlias: "promo-edited" });
    assert.equal(edited.status, 200);
    assert.equal(edited.json.link.alias, "promo-edited");
    const editedHit = await call(base, "GET", "/promo-edited");
    assert.equal(editedHit.status, 302);
    assert.equal(editedHit.headers.get("location"), "https://example.com/edited");
    const renameBack = await call(base, "PATCH", "/api/admin/links/promo-edited",
      { url: "https://example.com/ng", newAlias: "promo" });
    assert.equal(renameBack.json.link.alias, "promo");
    const banUser = await call(base, "POST",
      `/api/admin/users/${freeUserId}/ban`);
    assert.equal(banUser.json.user.banned, true);
    cookie = "";
    const bannedLogin = await call(base, "POST", "/api/auth/login",
      { email: "free@example.com", password: "newpassword456" });
    assert.equal(bannedLogin.status, 403);
    const ownerBannedHit = await call(base, "GET", "/promo");
    assert.equal(ownerBannedHit.status, 403);

    // non-admin can't reach admin endpoints
    cookie = "";
    await registerVerified(base, "Other", "other@example.com", "password123");
    const forbidden = await call(base, "GET", "/api/admin/users");
    assert.equal(forbidden.status, 403);


    // real paths + trust pages + safety + abuse (new upgrade)
    for (const [path, needle] of [["/pricing", /SnipLink/], ["/features", /SnipLink/],
        ["/refund", /Refund Policy/], ["/report-abuse", /Report abuse/],
        ["/privacy", /support@sniplink\.xyz/], ["/terms", /support@sniplink\.xyz/]]) {
      const page = await call(base, "GET", path);
      assert.equal(page.status, 200, path);
      assert.match(page.text, needle, path);
    }
    assert.match(home.text, /25 links a month/);
    assert.match(home.text, /Pro adds|Business/);
    const badDest = await call(base, "POST", "/api/guest/shorten",
      { url: "http://192.168.1.1/router" });
    assert.equal(badDest.status, 400);
    const loop = await call(base, "POST", "/api/guest/shorten",
      { url: "https://tinyurl.com/abc" });
    assert.equal(loop.status, 400);
    const report = await call(base, "POST", "/api/report-abuse",
      { url: "https://sniplink.xyz/bad", reason: "malware", details: "test" });
    assert.equal(report.status, 201);
    assert.ok(report.json.id);


    // ---- 4-tier pricing: Pro / Business gating, UTM, CSV, QR, scheduling, team ----
    // "Other" (other@example.com) is free; admin grants Pro
    const otherCookie = cookie;
    cookie = "";
    await call(base, "POST", "/api/auth/login",
      { email: "admin@example.com", password: "adminpass123" });
    const usersList = await call(base, "GET", "/api/admin/users");
    const otherUser = usersList.json.users.find((u) => u.email === "other@example.com");
    const grantPro = await call(base, "POST",
      `/api/admin/users/${otherUser.id}/grant-plan`, { plan: "pro" });
    assert.equal(grantPro.json.user.plan, "pro");
    cookie = otherCookie;
    const proAlias = await call(base, "POST", "/api/links",
      { url: "https://example.com/pro", alias: "prolink" });
    assert.equal(proAlias.status, 201);
    const proGeo = await call(base, "POST", "/api/links",
      { url: "https://example.com/x", geoRedirects: { NG: "https://example.com/ng" } });
    assert.equal(proGeo.status, 402);
    assert.equal(proGeo.json.requiredPlan, "business");
    const proBulk = await call(base, "POST", "/api/bulk",
      { urls: ["https://example.com/a"] });
    assert.equal(proBulk.status, 402);
    const utm = await call(base, "POST", "/api/utm/build",
      { url: "https://example.com/landing", source: "instagram",
        medium: "social", campaign: "launch" });
    assert.equal(utm.status, 200);
    assert.match(utm.json.url, /utm_source=instagram/);
    assert.match(utm.json.url, /utm_campaign=launch/);
    const csv = await call(base, "GET", "/api/export/links.csv");
    assert.equal(csv.status, 200);
    assert.match(csv.headers.get("content-type"), /text\/csv/);
    assert.match(csv.text, /prolink/);
    const qrStd = await call(base, "GET", "/api/qr/prolink");
    assert.equal(qrStd.status, 302);
    const qrCustom = await call(base, "GET",
      "/api/qr/prolink?color=075985&size=512");
    assert.equal(qrCustom.status, 302);
    assert.match(qrCustom.headers.get("location"), /color=075985/);
    // free user cannot customise QR or use UTM/CSV
    cookie = "";
    await registerVerified(base, "Free2", "free2@example.com", "password123");
    const freeQrCustom = await call(base, "GET",
      "/api/qr/prolink?color=075985");
    assert.equal(freeQrCustom.status, 402);
    const freeUtm = await call(base, "POST", "/api/utm/build",
      { url: "https://example.com/", source: "x" });
    assert.equal(freeUtm.status, 402);
    assert.equal(freeUtm.json.requiredPlan, "pro");
    const freeCsv = await call(base, "GET", "/api/export/links.csv");
    assert.equal(freeCsv.status, 402);
    // admin grants Business to Other; scheduling + team
    cookie = "";
    await call(base, "POST", "/api/auth/login",
      { email: "admin@example.com", password: "adminpass123" });
    const grantBiz = await call(base, "POST",
      `/api/admin/users/${otherUser.id}/grant-plan`, { plan: "business" });
    assert.equal(grantBiz.json.user.plan, "business");
    cookie = otherCookie;
    const future = Date.now() + 3600000;
    const scheduled = await call(base, "POST", "/api/links",
      { url: "https://example.com/later", alias: "later1", activateAt: future });
    assert.equal(scheduled.status, 201);
    const earlyHit = await call(base, "GET", "/later1");
    assert.equal(earlyHit.status, 200);
    assert.match(earlyHit.text, /scheduled|not yet/i);
    const invite = await call(base, "POST", "/api/team/invite",
      { email: "free2@example.com", role: "member" });
    assert.ok([200, 201].includes(invite.status), JSON.stringify(invite.json));
    const team = await call(base, "GET", "/api/team");
    assert.equal(team.status, 200);
    assert.ok(JSON.stringify(team.json).includes("free2@example.com"));
    // member sees workspace links
    cookie = "";
    await call(base, "POST", "/api/auth/login",
      { email: "free2@example.com", password: "password123" });
    const memberLinks = await call(base, "GET", "/api/my/links");
    assert.ok(JSON.stringify(memberLinks.json).includes("prolink"),
      "team member should see workspace links");


    // ---- 2FA (TOTP + backup codes) + suspicious-login alert ----
    // currently logged in as free2@example.com
    let sec = await call(base, "GET", "/api/account/2fa");
    assert.equal(sec.status, 200);
    assert.equal(sec.json.enabled, false);
    assert.ok(sec.json.lastLogin && sec.json.lastLogin.at);
    sec = await call(base, "POST", "/api/account/2fa/setup", {});
    assert.equal(sec.status, 200);
    assert.match(sec.json.secret, /^[A-Z2-7]{32}$/);
    assert.match(sec.json.otpauthUrl, /^otpauth:\/\/totp\//);
    const totpSecret = sec.json.secret;
    sec = await call(base, "POST", "/api/account/2fa/enable",
      { code: wrongTotp(totpSecret) });
    assert.equal(sec.status, 401);
    sec = await call(base, "POST", "/api/account/2fa/enable",
      { code: totpNow(totpSecret) });
    assert.equal(sec.status, 200);
    assert.equal(sec.json.backupCodes.length, 8);
    const backupCode = sec.json.backupCodes[0];
    cookie = "";
    let login2fa = await call(base, "POST", "/api/auth/login",
      { email: "free2@example.com", password: "password123" },
      { "X-Forwarded-For": "203.0.113.20" });
    assert.equal(login2fa.json.requires2fa, true);
    assert.ok(login2fa.json.challenge);
    assert.equal(login2fa.json.user, undefined);
    let challenge = login2fa.json.challenge;
    sec = await call(base, "POST", "/api/auth/login/2fa",
      { challenge, code: wrongTotp(totpSecret) },
      { "X-Forwarded-For": "203.0.113.20" });
    assert.equal(sec.status, 401);
    sec = await call(base, "POST", "/api/auth/login/2fa",
      { challenge, code: totpNow(totpSecret) },
      { "X-Forwarded-For": "203.0.113.20" });
    assert.equal(sec.status, 200);
    assert.equal(sec.json.user.twoFactorEnabled, true);
    // backup code once only
    cookie = "";
    login2fa = await call(base, "POST", "/api/auth/login",
      { email: "free2@example.com", password: "password123" },
      { "X-Forwarded-For": "203.0.113.21" });
    sec = await call(base, "POST", "/api/auth/login/2fa",
      { challenge: login2fa.json.challenge, code: backupCode },
      { "X-Forwarded-For": "203.0.113.21" });
    assert.equal(sec.status, 200);
    assert.equal(sec.json.backupCodesRemaining, 7);
    cookie = "";
    login2fa = await call(base, "POST", "/api/auth/login",
      { email: "free2@example.com", password: "password123" },
      { "X-Forwarded-For": "203.0.113.22" });
    sec = await call(base, "POST", "/api/auth/login/2fa",
      { challenge: login2fa.json.challenge, code: backupCode },
      { "X-Forwarded-For": "203.0.113.22" });
    assert.equal(sec.status, 401);
    // suspicious login email (new country + device), masked IP
    const sentMail = [];
    const realFetch = globalThis.fetch;
    process.env.RESEND_API_KEY = "test-key";
    globalThis.fetch = async (url, opts) => {
      if (String(url).includes("api.resend.com")) {
        sentMail.push(JSON.parse(opts.body));
        return new Response("{}", { status: 200 });
      }
      return realFetch(url, opts);
    };
    try {
      cookie = "";
      const susp = { "X-Forwarded-For": "9.8.7.6", "CF-IPCountry": "GH",
        "CF-IPCity": "Accra",
        "User-Agent": "Mozilla/5.0 (Linux; Android 14) Chrome/120 Mobile Safari" };
      login2fa = await call(base, "POST", "/api/auth/login",
        { email: "free2@example.com", password: "password123" }, susp);
      assert.equal(login2fa.json.requires2fa, true);
      sec = await call(base, "POST", "/api/auth/login/2fa",
        { challenge: login2fa.json.challenge, code: totpNow(totpSecret) }, susp);
      assert.equal(sec.status, 200);
    } finally {
      globalThis.fetch = realFetch;
      delete process.env.RESEND_API_KEY;
    }
    const alert = sentMail.find((m) => m.subject === "New sign-in to SnipLink");
    assert.ok(alert, "suspicious-login email sent");
    assert.equal(alert.to, "free2@example.com");
    assert.match(alert.html, /Accra/);
    assert.match(alert.html, /9\.8\.x\.x/);
    assert.ok(!alert.html.includes("9.8.7.6"));
    // disable with authenticator code; then normal login
    sec = await call(base, "POST", "/api/account/2fa/disable",
      { password: "wrong-password" });
    assert.equal(sec.status, 401);
    sec = await call(base, "POST", "/api/account/2fa/disable",
      { code: totpNow(totpSecret) });
    assert.equal(sec.status, 200);
    assert.equal(sec.json.enabled, false);
    cookie = "";
    const plainLogin = await call(base, "POST", "/api/auth/login",
      { email: "free2@example.com", password: "password123" },
      { "X-Forwarded-For": "203.0.113.23" });
    assert.equal(plainLogin.status, 200);
    assert.ok(plainLogin.json.user);
    assert.match(plainLogin.json.sessionToken, /^[a-f0-9]{64}$/);
    assert.equal(plainLogin.json.requires2fa, undefined);

    // Google fragment-session exchange (iOS Safari cookie persistence)
    const sessionToken = cookie.split("=")[1];
    assert.match(sessionToken, /^[a-f0-9]{64}$/);
    cookie = "";
    let sess = await call(base, "POST", "/api/auth/session",
      { token: "0".repeat(64) });
    assert.equal(sess.status, 401);
    sess = await call(base, "POST", "/api/auth/session", { token: "nope" });
    assert.equal(sess.status, 401);
    sess = await call(base, "POST", "/api/auth/session",
      { token: sessionToken });
    assert.equal(sess.status, 200);
    assert.equal(sess.json.user.email, "free2@example.com");
    assert.equal(sess.json.sessionToken, sessionToken);
    const exchanged = sess.headers.get("set-cookie") || "";
    assert.ok(exchanged.includes(`sniplink_session=${sessionToken}`));
    assert.match(exchanged, /HttpOnly; Path=\/; SameSite=Lax; Max-Age=2592000/);
    assert.ok(cookie.includes("sniplink_session"));
    const meAfter = await call(base, "GET", "/api/me");
    assert.equal(meAfter.json.user.email, "free2@example.com");
    assert.match(meAfter.headers.get("set-cookie") || "", /sniplink_session=/);
    assert.equal(meAfter.json.sessionToken, sessionToken);
    // Bearer-token fallback (no cookie at all, as when Safari drops it)
    cookie = "";
    let bearerMe = await call(base, "GET", "/api/me", null,
      { Authorization: `Bearer ${sessionToken}` });
    assert.equal(bearerMe.json.user.email, "free2@example.com");
    assert.ok(!(bearerMe.headers.get("set-cookie") || "")
      .includes("sniplink_session="),
      "no cookie refresh on bearer-only request");
    bearerMe = await call(base, "GET", "/api/me", null,
      { Authorization: `Bearer ${"0".repeat(64)}` });
    assert.equal(bearerMe.json.user, null);
    const bearerLogout = await call(base, "POST", "/api/auth/logout", null,
      { Authorization: `Bearer ${sessionToken}` });
    assert.equal(bearerLogout.status, 200);
    cookie = "";
    bearerMe = await call(base, "GET", "/api/me", null,
      { Authorization: `Bearer ${sessionToken}` });
    assert.equal(bearerMe.json.user, null);


    // ---- account password: change + create (Google-only) ----
    cookie = "";
    let pw = await call(base, "POST", "/api/auth/login",
      { email: "free2@example.com", password: "password123" });
    assert.equal(pw.json.user.hasPassword, true);
    const otherSession = pw.json.sessionToken;
    cookie = "";
    pw = await call(base, "POST", "/api/auth/login",
      { email: "free2@example.com", password: "password123" });
    const currentSession = pw.json.sessionToken;
    pw = await call(base, "POST", "/api/account/password",
      { currentPassword: "wrong-password", newPassword: "brandnewpass1" },
      { Authorization: `Bearer ${currentSession}` });
    assert.equal(pw.status, 401);
    pw = await call(base, "POST", "/api/account/password",
      { currentPassword: "password123", newPassword: "short" },
      { Authorization: `Bearer ${currentSession}` });
    assert.equal(pw.status, 400);
    pw = await call(base, "POST", "/api/account/password",
      { currentPassword: "password123", newPassword: "brandnewpass1" },
      { Authorization: `Bearer ${currentSession}` });
    assert.equal(pw.status, 200);
    assert.equal(pw.json.hasPassword, true);
    assert.equal(pw.json.created, false);
    cookie = "";
    pw = await call(base, "GET", "/api/me", null,
      { Authorization: `Bearer ${otherSession}` });
    assert.equal(pw.json.user, null, "other session signed out");
    pw = await call(base, "GET", "/api/me", null,
      { Authorization: `Bearer ${currentSession}` });
    assert.equal(pw.json.user.email, "free2@example.com",
      "current session kept");
    cookie = "";
    pw = await call(base, "POST", "/api/auth/login",
      { email: "free2@example.com", password: "password123" });
    assert.equal(pw.status, 401, "old password rejected");
    pw = await call(base, "POST", "/api/auth/login",
      { email: "free2@example.com", password: "brandnewpass1" });
    assert.equal(pw.status, 200, "new password works");
    // Google-only user creates a password (stub Google + Resend)
    process.env.GOOGLE_CLIENT_ID = "test-client";
    process.env.GOOGLE_CLIENT_SECRET = "test-secret";
    process.env.RESEND_API_KEY = "test-resend";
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
      return realFetch(url, opts);
    };
    try {
      cookie = "";
      pw = await call(base, "GET", "/api/auth/google");
      assert.equal(pw.status, 302);
      const state = new URL(pw.headers.get("location")).searchParams.get("state");
      pw = await call(base, "GET",
        `/api/auth/google/callback?code=abc&state=${state}`, null,
        { Cookie: `sniplink_oauth_state=${state}` });
      assert.equal(pw.status, 302);
      const gToken = new URLSearchParams(
        new URL(pw.headers.get("location")).hash.slice(1)).get("session");
      assert.match(gToken, /^[a-f0-9]{64}$/);
      cookie = "";
      pw = await call(base, "GET", "/api/me", null,
        { Authorization: `Bearer ${gToken}` });
      assert.equal(pw.json.user.email, "googleonly@example.com");
      assert.equal(pw.json.user.hasPassword, false);
      pw = await call(base, "POST", "/api/account/password",
        { newPassword: "createdpass123" },
        { Authorization: `Bearer ${gToken}` });
      assert.equal(pw.status, 200);
      assert.equal(pw.json.created, true);
      assert.equal(pw.json.hasPassword, true);
      assert.ok(pwMail.some((m) => /password was created/i.test(m.subject)),
        "password-created security email sent");
    } finally {
      globalThis.fetch = realFetch;
      delete process.env.GOOGLE_CLIENT_ID;
      delete process.env.GOOGLE_CLIENT_SECRET;
      delete process.env.RESEND_API_KEY;
    }
    cookie = "";
    pw = await call(base, "POST", "/api/auth/login",
      { email: "googleonly@example.com", password: "createdpass123" });
    assert.equal(pw.status, 200);
    assert.equal(pw.json.user.hasPassword, true);

    // ---- delete account (Settings danger zone) ----
    cookie = String();
    let del = await registerVerified(base, "Delete Me", "del@example.com", "password123");
    assert.equal(del.status, 201);
    const delToken = del.json.sessionToken;
    del = await call(base, "POST", "/api/links",
      { url: "https://example.com/bye" },
      { Authorization: `Bearer ${delToken}` });
    assert.equal(del.status, 201);
    const delAlias = del.json.link.alias;
    del = await call(base, "POST", "/api/account/delete",
      { confirm: "delete", password: "password123" },
      { Authorization: `Bearer ${delToken}` });
    assert.equal(del.status, 400, "wrong confirm rejected");
    del = await call(base, "POST", "/api/account/delete",
      { confirm: "DELETE", password: "wrong-password" },
      { Authorization: `Bearer ${delToken}` });
    assert.equal(del.status, 401, "wrong password rejected");
    // admin cannot self-delete
    cookie = String();
    del = await call(base, "POST", "/api/auth/login",
      { email: "admin@example.com", password: "adminpass123" });
    assert.equal(del.json.user.role, "admin");
    del = await call(base, "POST", "/api/account/delete",
      { confirm: "DELETE", password: "adminpass123" },
      { Authorization: `Bearer ${del.json.sessionToken}` });
    assert.equal(del.status, 403, "admin self-delete blocked");
    // successful delete + goodbye email + cleanup
    process.env.RESEND_API_KEY = "test-resend";
    const delMail = [];
    globalThis.fetch = async (url, opts) => {
      if (String(url).includes("api.resend.com")) {
        delMail.push(JSON.parse(opts.body));
        return new Response("{}", { status: 200 });
      }
      return realFetch(url, opts);
    };
    try {
      del = await call(base, "POST", "/api/account/delete",
        { confirm: "DELETE", password: "password123" },
        { Authorization: `Bearer ${delToken}` });
    } finally {
      globalThis.fetch = realFetch;
      delete process.env.RESEND_API_KEY;
    }
    assert.equal(del.status, 200);
    assert.equal(del.json.deleted, true);
    assert.ok(delMail.some((m) => /account was deleted/i.test(m.subject) &&
      m.to === "del@example.com"), "goodbye email sent");
    cookie = String();
    del = await call(base, "GET", "/api/me", null,
      { Authorization: `Bearer ${delToken}` });
    assert.equal(del.json.user, null, "deleted session gone");
    del = await call(base, "POST", "/api/auth/login",
      { email: "del@example.com", password: "password123" });
    assert.equal(del.status, 401, "deleted user cannot sign in");
    del = await call(base, "GET", "/" + delAlias);
    assert.notEqual(del.status, 302, "deleted user links gone");
    // Google-only delete with typed DELETE only
    process.env.GOOGLE_CLIENT_ID = "test-client";
    process.env.GOOGLE_CLIENT_SECRET = "test-secret";
    globalThis.fetch = async (url, opts) => {
      const u = String(url);
      if (u.includes("oauth2.googleapis.com/token"))
        return Response.json({ access_token: "x" });
      if (u.includes("googleapis.com/oauth2/v3/userinfo"))
        return Response.json({ sub: "g-2", email: "gdel@example.com",
          email_verified: true, name: "G Del" });
      return realFetch(url, opts);
    };
    try {
      cookie = String();
      del = await call(base, "GET", "/api/auth/google");
      const st = new URL(del.headers.get("location")).searchParams.get("state");
      del = await call(base, "GET",
        `/api/auth/google/callback?code=abc&state=${st}`, null,
        { Cookie: `sniplink_oauth_state=${st}` });
      const gDelToken = new URLSearchParams(
        new URL(del.headers.get("location")).hash.slice(1)).get("session");
      cookie = String();
      del = await call(base, "POST", "/api/account/delete",
        { confirm: "DELETE" }, { Authorization: `Bearer ${gDelToken}` });
      assert.equal(del.status, 200, "Google-only delete with typed DELETE");
    } finally {
      globalThis.fetch = realFetch;
      delete process.env.GOOGLE_CLIENT_ID;
      delete process.env.GOOGLE_CLIENT_SECRET;
    }
    // 2FA user deletes with authenticator code
    cookie = String();
    del = await registerVerified(base, "Two FA Del", "2fadel@example.com", "password123");
    const tfaToken = del.json.sessionToken;
    del = await call(base, "POST", "/api/account/2fa/setup", {},
      { Authorization: `Bearer ${tfaToken}` });
    const tfaSecret = del.json.secret;
    del = await call(base, "POST", "/api/account/2fa/enable",
      { code: totpNow(tfaSecret) },
      { Authorization: `Bearer ${tfaToken}` });
    assert.equal(del.status, 200);
    del = await call(base, "POST", "/api/account/delete",
      { confirm: "DELETE", code: wrongTotp(tfaSecret) },
      { Authorization: `Bearer ${tfaToken}` });
    assert.equal(del.status, 401, "wrong 2FA code rejected");
    del = await call(base, "POST", "/api/account/delete",
      { confirm: "DELETE", code: totpNow(tfaSecret) },
      { Authorization: `Bearer ${tfaToken}` });
    assert.equal(del.status, 200, "delete with 2FA code succeeds");

    // aggregate counters: breakdowns must not cap at 1,000 stored events
    cookie = "";
    await call(base, "POST", "/api/auth/login",
      { email: "admin@example.com", password: "adminpass123" });
    const legacy = await call(base, "GET", "/api/admin/links/legacyagg");
    const ls = legacy.json.stats;
    assert.equal(ls.clicks, 4290);
    assert.equal(ls.earlierClicks, 3290);
    for (const key of ["byCountry", "byRegion", "byCity", "byContinent",
      "byReferrer", "byUtmSource", "byUtmMedium", "byUtmCampaign",
      "byDestination", "byMatchedRule", "byVariant", "byDevice",
      "byBrowser", "byOs"])
      assert.equal(ls[key].reduce((a, r) => a + r.clicks, 0), 4290,
        `${key} sums to total clicks`);
    assert.equal(ls.byReferrer.find((r) => r.value === "Direct").clicks, 1000);
    assert.ok(ls.byReferrer.some((r) =>
      r.value.startsWith("Earlier clicks") && r.clicks === 3290));
    assert.equal(ls.clicksByDay.reduce((a, r) => a + r.clicks, 0), 1000);
    assert.equal(ls.clicksLast7d, 4290); // link is 2 days old: all clicks in window
    assert.equal(ls.clicksLast24h, 1000);
    assert.equal(ls.clicksLast24hIsMinimum, true);
    assert.equal(ls.uniqueVisitors, 489);
    assert.equal(ls.uniqueVisitorsIsMinimum, true);
    // a new click on the legacy link counts into aggregates exactly
    await call(base, "GET", "/legacyagg", null, { "CF-IPCountry": "NG" });
    const legacy2 = (await call(base, "GET", "/api/admin/links/legacyagg")).json.stats;
    assert.equal(legacy2.clicks, 4291);
    assert.equal(legacy2.earlierClicks, 3290);
    assert.equal(legacy2.byCountry.reduce((a, r) => a + r.clicks, 0), 4291);
    assert.equal(legacy2.clicksLast24h, 1001);

    // >1,000 live clicks: aggregates stay exact past the event cap
    cookie = "";
    await call(base, "POST", "/api/auth/login",
      { email: "admin@example.com", password: "adminpass123" });
    const aggLink = await call(base, "POST", "/api/links",
      { url: "https://example.com/agg", alias: "aggtest" });
    assert.equal(aggLink.status, 201);
    for (let i = 0; i < 1005; i++)
      await call(base, "GET", "/aggtest", null,
        { "CF-IPCountry": "NG", Referer: "https://www.google.com/" });
    const aggStats = (await call(base, "GET", "/api/my/links/aggtest/stats")).json;
    assert.equal(aggStats.clicks, 1005);
    assert.equal(aggStats.earlierClicks, 0);
    assert.equal(aggStats.byCountry[0].clicks, 1005);
    assert.equal(aggStats.byReferrer[0].clicks, 1005);
    assert.equal(aggStats.clicksLast24h, 1005);
    assert.equal(aggStats.clicksLast24hIsMinimum, false);
    assert.equal(aggStats.recentClicks.length, 50);

    console.log("All smoke tests passed ✓");
  } finally {
    server.close();
  }
})().catch((err) => { console.error(err); process.exit(1); });
