"use strict";
/* SnipLink frontend — landing, pricing, auth, dashboard, admin (hash routing).
   Works against the Node backend. On GitHub Pages (static) the guest
   shortener falls back to instant links so the page still functions. */

const app = document.getElementById("app");
let me = null;
let plans = null;

const esc = (s) => String(s ?? "").replace(/[&<>"']/g,
  (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

function navigate(path) {
  history.pushState(null, "", path);
  route();
}
document.addEventListener("click", (e) => {
  const a = e.target.closest && e.target.closest('a[href^="/"]');
  if (!a || a.target === "_blank") return;
  const path = a.getAttribute("href");
  if (/^\/(pricing|features|login|signup|forgot|reset|dashboard|admin|checkout-success)(\?|$)/.test(path) || path === "/") {
    e.preventDefault();
    navigate(path);
  }
});
window.addEventListener("popstate", () => route());

async function api(path, options = {}) {
  const res = await fetch(path, {
    headers: { "Content-Type": "application/json" },
    credentials: "same-origin",
    ...options,
    body: options.body ? JSON.stringify(options.body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data.error || `Request failed (${res.status})`);
    err.status = res.status;
    throw err;
  }
  return data;
}
const isPremium = () => me && me.plan === "premium";

async function loadMe() {
  try { me = (await api("/api/me")).user; } catch { me = null; }
  renderNav();
}
function renderNav() {
  const el = document.getElementById("nav-auth");
  if (me) {
    el.innerHTML = `
      <a href="/dashboard">My links</a>
      ${me.role === "admin" ? '<a href="/admin">Admin</a>' : ""}
      <span class="badge ${isPremium() ? "premium" : "free"}">${isPremium() ? "⭐ Premium" : "Free"}</span>
      <a href="#" id="nav-logout">Log out (${esc(me.name.split(" ")[0])})</a>`;
    document.getElementById("nav-logout").addEventListener("click", async (e) => {
      e.preventDefault();
      await api("/api/auth/logout", { method: "POST" }).catch(() => {});
      me = null; renderNav(); navigate("/");
    });
  } else {
    el.innerHTML = `<a href="/login">Log in</a>
      <a class="button-like primary" href="/signup">Sign up free</a>`;
  }
}

function errorBox(msg) { return msg ? `<p class="error" role="alert">${esc(msg)}</p>` : ""; }

async function googleButton() {
  if (!plans) { try { plans = await api("/api/plans"); } catch { plans = {}; } }
  if (!plans.providers?.google) return "";
  return `<a class="button-like" href="/api/auth/google"
    style="display:flex;align-items:center;justify-content:center;gap:10px;width:100%;padding:13px;margin-bottom:6px">
    <svg width="19" height="19" viewBox="0 0 48 48"><path fill="#FFC107" d="M43.6 20.1H42V20H24v8h11.3C33.7 32.7 29.2 36 24 36c-6.6 0-12-5.4-12-12s5.4-12 12-12c3.1 0 5.8 1.2 8 3l5.7-5.7C34.3 6.1 29.3 4 24 4 13 4 4 13 4 24s9 20 20 20 20-9 20-20c0-1.3-.1-2.6-.4-3.9z"/><path fill="#FF3D00" d="M6.3 14.7l6.6 4.8C14.7 15.1 19 12 24 12c3.1 0 5.8 1.2 8 3l5.7-5.7C34.3 6.1 29.3 4 24 4 16.3 4 9.7 8.3 6.3 14.7z"/><path fill="#4CAF50" d="M24 44c5.2 0 9.9-2 13.4-5.2l-6.2-5.2C29.2 35.1 26.7 36 24 36c-5.2 0-9.6-3.3-11.3-8l-6.5 5C9.5 39.6 16.2 44 24 44z"/><path fill="#1976D2" d="M43.6 20.1H42V20H24v8h11.3c-.8 2.3-2.3 4.3-4.1 5.6l6.2 5.2C36.9 35.2 44 30 44 24c0-1.3-.1-2.6-.4-3.9z"/></svg>
    Continue with Google</a>
    <p class="hint" style="text-align:center;margin:10px 0">— or with email —</p>`;
}

// ---------- home ----------
function recentLinks() {
  try { return JSON.parse(localStorage.getItem("sniplink-recent") || "[]"); } catch { return []; }
}
function saveRecent(link, url) {
  const list = [{ shortUrl: link.shortUrl, url, at: Date.now() },
    ...recentLinks().filter((r) => r.shortUrl !== link.shortUrl)].slice(0, 5);
  try { localStorage.setItem("sniplink-recent", JSON.stringify(list)); } catch {}
  renderRecent();
}
function renderRecent() {
  const el = document.getElementById("recent-links");
  if (!el) return;
  const list = recentLinks();
  el.innerHTML = list.length ? `<h3>Your recent links</h3>` + list.map((r) => `
    <div class="row-between" style="padding:8px 0;border-bottom:1px solid var(--line)">
      <span style="min-width:0"><a href="${esc(r.shortUrl)}" target="_blank" rel="noopener"><strong>${esc(r.shortUrl.replace(/^https?:\/\//, ""))}</strong></a>
      <span class="hint" style="display:block;word-break:break-all">${esc(r.url)}</span></span>
      <button type="button" class="small copy-recent" data-url="${esc(r.shortUrl)}">Copy</button>
    </div>`).join("") : "";
  el.querySelectorAll(".copy-recent").forEach((b) => b.addEventListener("click", () => {
    navigator.clipboard.writeText(b.dataset.url).catch(() => {});
    b.textContent = "Copied ✓";
  }));
}

function viewHome() {
  app.innerHTML = `
  <section class="hero">
    <h1>Create short, memorable links<br>in seconds</h1>
    <p>Shorten free — no account needed. Free accounts get 25 links a month with
       basic click counts. Premium adds geo &amp; device redirects, full analytics,
       QR codes, custom domains and password protection.</p>
  </section>

  <section class="card" aria-label="URL shortener">
    <form id="guest-form">
      <label for="guest-url">Enter a long URL to shorten</label>
      <input id="guest-url" type="url" inputmode="url" required
        placeholder="https://example.com/your/very/long/page?with=tracking">
      <label for="guest-alias">Custom alias <span class="optional">(optional${isPremium() ? "" : " · ⭐ Premium"})</span></label>
      <div class="alias-row">
        <span class="alias-prefix">sniplink.xyz/</span>
        <input id="guest-alias" type="text" pattern="[A-Za-z0-9][A-Za-z0-9_-]{1,39}"
          placeholder="my-link" autocomplete="off">
      </div>
      <p style="margin-top:16px"><button class="primary big" type="submit" style="width:100%">Shorten URL</button></p>
      <p class="hint">${me
        ? "This link will be saved to your account."
        : 'No account needed. <a href="/signup">Create a free account</a> to keep your links, see click counts and unlock Premium features.'}</p>
      <div id="guest-result"></div>
    </form>
    <div id="recent-links" style="margin-top:14px"></div>
  </section>

  <section class="stats-grid" aria-label="Why SnipLink">
    <div class="stat"><div class="num">25</div><div class="lbl">free links / month</div></div>
    <div class="stat"><div class="num">🌍</div><div class="lbl">geo redirects by city</div></div>
    <div class="stat"><div class="num">₦5,000</div><div class="lbl">Premium / month</div></div>
    <div class="stat"><div class="num">10s</div><div class="lbl">to your first link</div></div>
  </section>

  <section class="card">
    <h2 style="text-align:center">How it works</h2>
    <div class="grid" style="margin-bottom:0">
      <div class="feature"><div class="icon">1️⃣</div><h3>Paste your URL</h3>
        <p>Drop in any long link — product page, form, video or WhatsApp chat.</p></div>
      <div class="feature"><div class="icon">2️⃣</div><h3>Customise it</h3>
        <p>Pick a memorable alias, add geo rules, a password or an expiry date.</p></div>
      <div class="feature"><div class="icon">3️⃣</div><h3>Share &amp; track</h3>
        <p>Post it anywhere and watch clicks by country, referrer and device.</p></div>
    </div>
  </section>

  <section id="features">
    <h2 style="text-align:center;margin-top:34px">Everything a link can do</h2>
    <div class="grid">
    ${[
      ["🌍", "Geo redirects ⭐ Premium", "One link, different destination per country, region or city. Nigeria sees the Naira page, Ghana sees the Cedi page."],
      ["📊", "Full click analytics ⭐ Premium", "Country, city, referrer, UTM campaign, device and browser for every click — know which ad actually worked."],
      ["✏️", "Custom aliases & domains ⭐ Premium", "sniplink.xyz/promo instead of random characters. Memorable, trustworthy, clickable."],
      ["🔒", "Password & expiry ⭐ Premium", "Lock sensitive links behind a password, set expiry dates and click limits for campaigns."],
      ["📱", "QR codes & device redirects ⭐ Premium", "Turn any short link into a printable QR code for flyers, packaging and events."],
      ["⚡", "Bulk, API, A/B & bio ⭐ Premium", "Shorten 100 links at once, automate with API keys, split-test destinations and publish a link-in-bio page."],
    ].map(([icon, title, text]) => `
      <div class="feature"><div class="icon">${icon}</div><h3>${title}</h3><p>${text}</p></div>`).join("")}
    </div>
  </section>

  <section class="card">
    <h2 style="text-align:center">Built for how you share</h2>
    <div class="tabs" role="tablist" style="justify-content:center">
      ${["WhatsApp", "Instagram", "Business", "Creators"].map((t, i) =>
        `<button type="button" class="use-tab${i === 0 ? " active" : ""}" data-tab="${t}">${t}</button>`).join("")}
    </div>
    <p id="use-text" style="text-align:center;line-height:1.65;max-width:640px;margin:0 auto"></p>
  </section>

  <section class="card">
    <h2 style="text-align:center">SnipLink vs the old guard</h2>
    <table>
      <tr><th>Feature</th><th>SnipLink</th><th>TinyURL</th><th>Bitly</th></tr>
      <tr><td>Free links</td><td>25 / month</td><td>Basic</td><td>Limited</td></tr>
      <tr><td>Geo redirects</td><td>✅ City-level</td><td>❌</td><td>Paid tiers</td></tr>
      <tr><td>Full analytics</td><td>✅ Premium</td><td>Limited</td><td>Paid tiers</td></tr>
      <tr><td>QR codes &amp; passwords</td><td>✅ Premium</td><td>❌</td><td>Paid tiers</td></tr>
      <tr><td>Naira pricing</td><td>✅ ₦5,000/mo</td><td>❌</td><td>❌</td></tr>
    </table>
    <p class="hint" style="text-align:center">Read the full comparison on our
      <a href="https://blog.sniplink.xyz/sniplink-vs-tinyurl-bitly">blog</a>.</p>
  </section>

  <section class="card">
    <h2 style="text-align:center">Frequently asked questions</h2>
    ${[
      ["Is SnipLink free?", "Yes. The free plan shortens 25 links a month with click counts, and links never expire. Premium unlocks custom aliases, geo redirects, full analytics, QR codes, passwords, bulk shortening and API access."],
      ["Do short links expire?", "No — links never expire unless you set an expiry date or click limit yourself (Premium)."],
      ["Can I track who clicks?", "Free accounts see click counts. Premium shows country, region, city, referrer, UTM tags, device, browser, unique visitors and daily trends. Raw IP addresses are never stored."],
      ["What is a geo redirect?", "One short link that sends visitors to different pages by location — city, region, country or continent — with a default for everyone else."],
      ["How do I pay for Premium?", "By card in USD via Stripe ($9/month) or in Naira via Paystack (₦5,000/month), with yearly discounts."],
    ].map(([q, a]) => `<details style="border-bottom:1px solid var(--line);padding:12px 0">
      <summary style="font-weight:700;cursor:pointer;min-height:44px;display:flex;align-items:center">${q}</summary>
      <p class="hint" style="font-size:1rem">${a}</p></details>`).join("")}
  </section>

  <section class="card" style="text-align:center">
    <h2>Start free. Upgrade when you grow.</h2>
    <p class="hint">Join creators and businesses shortening smarter with SnipLink.</p>
    <p><a class="button-like gold big" href="/signup">Create free account</a>
       <a class="button-like big" href="/pricing">See plans &amp; pricing</a></p>
  </section>`;

  const useText = {
    WhatsApp: "Clean, trustworthy links for broadcasts and status — a different alias per message, with clicks by city so you know which broadcast sold.",
    Instagram: "One memorable bio link, dedicated aliases for stories and reels, and referrer analytics that show what actually drives traffic.",
    Business: "QR codes for packaging and flyers, geo redirects to the nearest branch, and password links for client documents.",
    Creators: "Speakable aliases for video, expiring links for limited drops, and daily click charts after every post.",
  };
  const useEl = document.getElementById("use-text");
  useEl.textContent = useText.WhatsApp;
  document.querySelectorAll(".use-tab").forEach((b) => b.addEventListener("click", () => {
    document.querySelectorAll(".use-tab").forEach((x) => x.classList.remove("active"));
    b.classList.add("active");
    useEl.textContent = useText[b.dataset.tab];
  }));
  renderRecent();

  document.getElementById("guest-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const out = document.getElementById("guest-result");
    const url = document.getElementById("guest-url").value.trim();
    const alias = document.getElementById("guest-alias").value.trim().toLowerCase();
    if (alias && !isPremium()) {
      out.innerHTML = `<div class="upsell">⭐ Custom aliases are a Premium feature.
        <a href="/pricing">Upgrade to claim sniplink.xyz/${esc(alias)}</a> — or clear the alias to shorten free.</div>`;
      return;
    }
    out.innerHTML = "<p class='hint'>Shortening…</p>";
    try {
      const body = alias ? { url, alias } : { url };
      const data = me
        ? await api("/api/links", { method: "POST", body })
        : await api("/api/guest/shorten", { method: "POST", body });
      const link = data.link;
      out.innerHTML = `<div class="result">
        <div>Your short link:</div>
        <a href="${esc(link.shortUrl)}" target="_blank" rel="noopener">${esc(link.shortUrl)}</a>
        <div class="actions" style="margin-top:10px">
          <button type="button" id="copy-btn">Copy</button>
          <button type="button" id="share-btn">Share</button>
          ${me ? '<a class="button-like" href="/dashboard">Manage in dashboard</a>'
               : '<a class="button-like" href="/signup">Save links with a free account</a>'}
        </div></div>`;
      saveRecent(link, url);
      document.getElementById("copy-btn").addEventListener("click", (ev) => {
        navigator.clipboard.writeText(link.shortUrl).catch(() => {});
        ev.target.textContent = "Copied ✓";
      });
      document.getElementById("share-btn").addEventListener("click", async () => {
        if (navigator.share) { try { await navigator.share({ url: link.shortUrl }); } catch {} }
        else { navigator.clipboard.writeText(link.shortUrl).catch(() => {}); }
      });
    } catch (err) {
      if (err.status === 404 || err instanceof TypeError) {
        const payload = btoa(unescape(encodeURIComponent(
          JSON.stringify({ u: url.startsWith("http") ? url : "https://" + url }))))
          .replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
        const instant = `${location.origin}${location.pathname}?r=${payload}`;
        out.innerHTML = `<div class="result"><div>Your short link:</div>
          <a href="${esc(instant)}" target="_blank" rel="noopener">${esc(instant)}</a>
          <p class="hint">Accounts, analytics and premium features need the backend deployed — see the README.</p></div>`;
      } else out.innerHTML = errorBox(err.message);
    }
  });
}


function viewFeatures() {
  document.title = "Features — SnipLink";
  viewHome();
  setTimeout(() => document.getElementById("features")
    ?.scrollIntoView({ behavior: "smooth" }), 50);
}

// ---------- pricing ----------
async function viewPricing() {
  if (!plans) {
    try { plans = await api("/api/plans"); }
    catch {
      plans = { free: { linkLimitPerMonth: 25 }, providers: {},
        premium: { prices: { monthly: { usd: 9, ngn: 5000 },
                             yearly: { usd: 79, ngn: 45000 } } } };
    }
  }
  const p = plans.premium.prices;
  app.innerHTML = `
  <h1 class="page" style="text-align:center">Simple pricing</h1>
  <p class="hint" style="text-align:center">Start free. Upgrade for the full toolkit.
     Pay by card worldwide (Stripe, USD) or in Naira (Paystack).</p>
  <section class="pricing">
    <div class="plan">
      <h2>Free</h2>
      <div class="price">$0</div>
      <p class="hint">Forever free</p>
      <ul>
        <li>Shorten links</li>
        <li>${plans.free.linkLimitPerMonth} links / month</li>
        <li>Basic click count</li>
        <li>Links never expire</li>
        <li class="no">Custom aliases</li>
        <li class="no">Geo redirects</li>
        <li class="no">Full analytics</li>
        <li class="no">QR codes, passwords, API</li>
      </ul>
      ${me && !isPremium()
        ? '<button disabled>Your current plan</button>'
        : '<a class="button-like" href="/signup">Create free account</a>'}
    </div>
    <div class="plan featured">
      <h2>⭐ Premium</h2>
      <div class="price">$${p.monthly.usd}<span class="hint">/month</span></div>
      <p class="hint">or $${p.yearly.usd}/year · ₦${p.monthly.ngn.toLocaleString()}/month · ₦${p.yearly.ngn.toLocaleString()}/year</p>
      <ul>
        <li>Unlimited links</li>
        <li>Custom aliases</li>
        <li>Geo redirects (country / region / city)</li>
        <li>Full analytics: geo, referrer, UTM, device</li>
        <li>QR codes</li>
        <li>Password-protected links</li>
        <li>Link expiry & click limits</li>
        <li>Bulk shortening (100 at once)</li>
        <li>API access</li>
        <li>Titles, tags & link editing</li>
        <li>Device redirects & open-in-browser</li>
        <li>Custom domains</li>
        <li>A/B link rotation</li>
        <li>Link-in-bio page</li>
        <li>Broken-link email alerts</li>
      </ul>
      <div id="checkout-area">
        ${isPremium()
          ? `<p class="success">You're Premium${me.planExpiresAt
              ? ` until ${new Date(me.planExpiresAt).toLocaleDateString()}` : ""} 🎉</p>`
          : me ? `
            <label for="plan-select">Billing period</label>
            <select id="plan-select">
              <option value="monthly">Monthly — $${p.monthly.usd} / ₦${p.monthly.ngn.toLocaleString()}</option>
              <option value="yearly">Yearly — $${p.yearly.usd} / ₦${p.yearly.ngn.toLocaleString()} (best value)</option>
            </select>
            <div class="actions" style="margin-top:14px">
              <button class="gold" id="pay-stripe">Pay with card (USD)</button>
              <button class="gold" id="pay-paystack">Pay in Naira</button>
            </div>
            <div id="pay-error"></div>`
          : '<a class="button-like gold" href="/signup">Sign up & upgrade</a>'}
      </div>
    </div>
  </section>`;
  for (const provider of ["stripe", "paystack"]) {
    const btn = document.getElementById(`pay-${provider}`);
    if (!btn) continue;
    btn.addEventListener("click", async () => {
      btn.disabled = true; btn.textContent = "Redirecting to checkout…";
      try {
        const { checkoutUrl } = await api("/api/checkout", { method: "POST",
          body: { provider, plan: document.getElementById("plan-select").value } });
        location.href = checkoutUrl;
      } catch (err) {
        document.getElementById("pay-error").innerHTML = errorBox(err.message);
        btn.disabled = false; btn.textContent = provider === "stripe" ? "Pay with card (USD)" : "Pay in Naira";
      }
    });
  }
}

// ---------- auth views ----------
function viewSignup() {
  app.innerHTML = `<section class="card narrow">
    <h1 class="page">Create your free account</h1>
    <p class="hint">Keep all your links in one place and track their clicks.
      We'll email you a verification code to confirm your address.</p>
    <div id="google-slot"></div>
    <form id="signup-form">
      <label for="name">Your name</label>
      <input id="name" required autocomplete="name" placeholder="Ada Lovelace">
      <label for="email">Email</label>
      <input id="email" type="email" required autocomplete="email" placeholder="you@example.com">
      <label for="password">Password</label>
      <input id="password" type="password" required minlength="8"
        autocomplete="new-password" placeholder="At least 8 characters">
      <div id="form-error"></div>
      <button class="primary" id="signup-btn" style="width:100%;margin-top:20px;padding:14px">Email me a verification code</button>
    </form>
    <form id="verify-form" hidden>
      <p class="result" id="verify-msg"></p>
      <label for="code">6-digit verification code</label>
      <input id="code" inputmode="numeric" autocomplete="one-time-code" pattern="[0-9]{6}"
        maxlength="6" required placeholder="123456"
        style="font-size:1.6rem;letter-spacing:10px;text-align:center;font-weight:800">
      <div id="verify-error"></div>
      <button class="primary" id="verify-btn" style="width:100%;margin-top:20px;padding:14px">Verify &amp; create account</button>
      <p class="hint" style="text-align:center;margin-top:14px">
        Didn't get it? <a href="#" id="resend-code">Resend code</a> ·
        <a href="#" id="change-email">Use a different email</a></p>
    </form>
    <p class="hint" style="text-align:center;margin-top:16px">
      Already have an account? <a href="/login">Log in</a></p>
  </section>`;
  googleButton().then((h) => { const el = document.getElementById("google-slot"); if (el) el.innerHTML = h; });
  let pendingEmail = "";
  document.getElementById("signup-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const btn = document.getElementById("signup-btn");
    btn.disabled = true; btn.textContent = "Sending code…";
    try {
      const email = document.getElementById("email").value.trim();
      await api("/api/auth/register/start", { method: "POST", body: {
        name: document.getElementById("name").value,
        email,
        password: document.getElementById("password").value } });
      pendingEmail = email;
      document.getElementById("signup-form").hidden = true;
      document.getElementById("verify-form").hidden = false;
      document.getElementById("verify-msg").innerHTML =
        `📧 We sent a 6-digit code to <strong>${esc(email)}</strong>. Enter it below — it expires in 15 minutes. Check spam if you don't see it.`;
      document.getElementById("code").focus();
    } catch (err) {
      document.getElementById("form-error").innerHTML = errorBox(err.message);
      btn.disabled = false; btn.textContent = "Email me a verification code";
    }
  });
  document.getElementById("verify-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const btn = document.getElementById("verify-btn");
    btn.disabled = true; btn.textContent = "Verifying…";
    try {
      const { user } = await api("/api/auth/register/verify", { method: "POST", body: {
        email: pendingEmail, code: document.getElementById("code").value.trim() } });
      me = user; renderNav(); navigate("/dashboard");
    } catch (err) {
      document.getElementById("verify-error").innerHTML = errorBox(err.message);
      btn.disabled = false; btn.textContent = "Verify & create account";
    }
  });
  document.getElementById("resend-code").addEventListener("click", async (e) => {
    e.preventDefault();
    try {
      await api("/api/auth/register/resend", { method: "POST", body: { email: pendingEmail } });
      document.getElementById("verify-error").innerHTML =
        `<p class="success">A new code is on its way to ${esc(pendingEmail)}.</p>`;
    } catch (err) {
      document.getElementById("verify-error").innerHTML = errorBox(err.message);
    }
  });
  document.getElementById("change-email").addEventListener("click", (e) => {
    e.preventDefault();
    document.getElementById("verify-form").hidden = true;
    const form = document.getElementById("signup-form");
    form.hidden = false;
    const btn = document.getElementById("signup-btn");
    btn.disabled = false; btn.textContent = "Email me a verification code";
  });
}
function viewLogin() {
  app.innerHTML = `<section class="card narrow">
    <h1 class="page">Welcome back</h1>
    <div id="google-slot"></div>
    <form id="login-form">
      <label for="email">Email</label>
      <input id="email" type="email" required autocomplete="email">
      <label for="password">Password</label>
      <input id="password" type="password" required autocomplete="current-password">
      <div id="form-error"></div>
      <button class="primary" style="width:100%;margin-top:20px;padding:14px">Log in</button>
    </form>
    <p class="hint" style="text-align:center;margin-top:16px">
      <a href="/forgot">Forgot your password?</a> ·
      New here? <a href="/signup">Sign up free</a></p>
  </section>`;
  googleButton().then((h) => { const el = document.getElementById("google-slot"); if (el) el.innerHTML = h; });
  document.getElementById("login-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    try {
      const { user } = await api("/api/auth/login", { method: "POST", body: {
        email: document.getElementById("email").value,
        password: document.getElementById("password").value } });
      me = user; renderNav();
      navigate(user.role === "admin" ? "/admin" : "/dashboard");
    } catch (err) {
      document.getElementById("form-error").innerHTML = errorBox(err.message);
    }
  });
}
function viewForgot() {
  app.innerHTML = `<section class="card narrow">
    <h1 class="page">Forgot your password?</h1>
    <p class="hint">Enter your account email and we'll send you a reset link.</p>
    <form id="forgot-form">
      <label for="email">Email</label>
      <input id="email" type="email" required autocomplete="email">
      <div id="form-msg"></div>
      <button class="primary" style="width:100%;margin-top:20px;padding:14px">Send reset link</button>
    </form>
    <p class="hint" style="text-align:center;margin-top:16px">
      Remembered it? <a href="/login">Log in</a></p>
  </section>`;
  document.getElementById("forgot-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const msg = document.getElementById("form-msg");
    try {
      const data = await api("/api/auth/forgot", { method: "POST",
        body: { email: document.getElementById("email").value } });
      msg.innerHTML = `<p class="success">${esc(data.message)}</p>` +
        (data.devResetUrl
          ? `<p class="hint">Dev mode reset link: <a href="${esc(data.devResetUrl)}">${esc(data.devResetUrl)}</a></p>` : "");
    } catch (err) { msg.innerHTML = errorBox(err.message); }
  });
}
function viewReset(params) {
  const token = params.get("token") || "";
  app.innerHTML = `<section class="card narrow">
    <h1 class="page">Set a new password</h1>
    <form id="reset-form">
      <label for="password">New password</label>
      <input id="password" type="password" required minlength="8" autocomplete="new-password">
      <div id="form-msg"></div>
      <button class="primary" style="width:100%;margin-top:20px;padding:14px">Reset password</button>
    </form>
  </section>`;
  document.getElementById("reset-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const msg = document.getElementById("form-msg");
    try {
      await api("/api/auth/reset", { method: "POST", body: { token,
        password: document.getElementById("password").value } });
      msg.innerHTML = `<p class="success">Password reset. <a href="/login">Log in</a></p>`;
    } catch (err) { msg.innerHTML = errorBox(err.message); }
  });
}
async function viewCheckoutSuccess(params) {
  app.innerHTML = `<section class="card narrow" style="text-align:center">
    <h1 class="page">Confirming your payment…</h1><p class="hint">One moment.</p></section>`;
  try {
    const qs = new URLSearchParams({ provider: params.get("provider") || "stripe",
      session_id: params.get("session_id") || "",
      reference: params.get("reference") || "" });
    const data = await api(`/api/checkout/verify?${qs}`);
    me = data.user; renderNav();
    app.innerHTML = `<section class="card narrow" style="text-align:center">
      <h1 class="page">${data.paid ? "⭐ You're Premium!" : "Payment not confirmed yet"}</h1>
      <p class="hint">${data.paid
        ? "All premium features are unlocked: geo redirects, full analytics, QR codes, passwords, bulk shortening and API access."
        : "If you just paid, give it a few seconds and refresh — or check your dashboard."}</p>
      <p><a class="button-like primary" href="/dashboard">Go to my dashboard</a></p>
    </section>`;
  } catch (err) {
    app.innerHTML = `<section class="card narrow">${errorBox(err.message)}
      <p><a href="/dashboard">Go to dashboard</a></p></section>`;
  }
}

// ---------- dashboard ----------
function geoRuleRow(rule = {}) {
  const row = document.createElement("div");
  row.className = "geo-rule";
  row.innerHTML = `
    <input class="geo-country" placeholder="NG" maxlength="2" style="text-transform:uppercase" value="${esc(rule.country || "")}">
    <input class="geo-region" placeholder="Region (optional)" value="${esc(rule.region || "")}">
    <input class="geo-city" placeholder="City (optional)" value="${esc(rule.city || "")}">
    <input class="geo-url" placeholder="Destination URL for this geo" value="${esc(rule.url || "")}">
    <button type="button" class="small">Remove</button>`;
  row.querySelector("button").addEventListener("click", () => row.remove());
  return row;
}
function collectGeoRules(scope) {
  const rules = [];
  for (const row of (scope || document).querySelectorAll(".geo-rule")) {
    const country = row.querySelector(".geo-country").value.trim().toUpperCase();
    const region = row.querySelector(".geo-region").value.trim();
    const city = row.querySelector(".geo-city").value.trim();
    const url = row.querySelector(".geo-url").value.trim();
    if (!country && !url) continue;
    const rule = { country, url };
    if (region) rule.region = region;
    if (city) rule.city = city;
    rules.push(rule);
  }
  return rules;
}
function bars(title, rows) {
  if (!rows || !rows.length) return "";
  const max = Math.max(...rows.map((r) => r.clicks));
  return `<h3>${esc(title)}</h3>` + rows.slice(0, 8).map((r) => `
    <div class="bar-row"><span>${esc(r.value)}</span>
      <div class="bar-track"><div class="bar-fill" style="width:${Math.round(r.clicks / max * 100)}%"></div></div>
      <strong>${r.clicks}</strong></div>`).join("");
}


// ===== Advanced statistics (area chart, donut, bars, world map) =====
const STAT_COLORS = ["#1b4f72", "#38a3d1", "#7ec8e3", "#d9a441", "#e3c07f", "#5b8e7d", "#9b7ec8", "#c86b98"];
const COUNTRY_CENTROIDS = {
  NG:[9.6,7.5],GH:[7.9,-1.2],KE:[0.5,37.9],ZA:[-29,24.7],EG:[26.8,30.8],MA:[31.8,-6],DZ:[28,1.7],TN:[33.9,9.6],
  CI:[7.5,-5.5],CM:[5.7,12.5],SN:[14.4,-14.5],ET:[9.1,40.5],TZ:[-6.4,34.9],UG:[1.4,32.4],AO:[-12.3,17.9],MZ:[-17.3,35.5],
  US:[39.8,-98.6],CA:[56.1,-106.3],MX:[23.6,-102.6],BR:[-14.2,-51.9],AR:[-38.4,-63.6],CO:[4.6,-74.1],CL:[-31.8,-70.7],PE:[-9.2,-75],
  GB:[54,-2.5],IE:[53.4,-8.2],FR:[46.6,2.5],DE:[51.1,10.4],ES:[40.2,-3.6],IT:[42.8,12.8],NL:[52.2,5.3],BE:[50.6,4.6],
  CH:[46.8,8.2],AT:[47.6,14.1],SE:[62,15],NO:[64.5,11.5],DK:[56.3,9.5],FI:[64,26],PL:[51.9,19.4],PT:[39.6,-8],
  RU:[60,90],UA:[48.4,31.2],TR:[39,35.2],AE:[24.2,54.3],SA:[24.6,45.1],QA:[25.3,51.2],IL:[31,34.9],IN:[21.1,78.4],
  PK:[30.4,69.3],BD:[23.7,90.4],CN:[35,104.9],JP:[36.2,138.3],KR:[36.5,127.9],SG:[1.35,103.8],MY:[4.2,102.2],
  ID:[-2.2,118],PH:[12.9,121.8],VN:[14.1,108.3],TH:[15.9,101],AU:[-25.3,133.8],NZ:[-41.8,172.8]
};
function countryLabel(code) {
  if (!code || code === "Unknown") return "Unknown";
  try {
    const name = new Intl.DisplayNames(["en"], { type: "region" }).of(code);
    const flag = /^[A-Z]{2}$/.test(code)
      ? String.fromCodePoint(...[...code].map((c) => 127397 + c.charCodeAt(0))) : "";
    return `${flag} ${name || code}`.trim();
  } catch { return code; }
}
function pct(part, total) { return total ? Math.round(part / total * 100) : 0; }

function areaChart(hourly) {
  const data = (hourly && hourly.length === 24) ? hourly
    : Array.from({ length: 24 }, (_, i) => ({ t: Date.now() - (23 - i) * 3600000, clicks: 0 }));
  const W = 720, H = 240, padL = 38, padR = 12, padT = 16, padB = 30;
  const max = Math.max(4, ...data.map((d) => d.clicks));
  const niceMax = Math.ceil(max / 4) * 4;
  const x = (i) => padL + i * (W - padL - padR) / 23;
  const y = (v) => padT + (1 - v / niceMax) * (H - padT - padB);
  const pts = data.map((d, i) => [x(i), y(d.clicks)]);
  // smooth path (catmull-rom -> bezier)
  let line = `M ${pts[0][0]} ${pts[0][1]}`;
  for (let i = 0; i < pts.length - 1; i++) {
    const p0 = pts[Math.max(0, i - 1)], p1 = pts[i], p2 = pts[i + 1], p3 = pts[Math.min(23, i + 2)];
    const c1x = p1[0] + (p2[0] - p0[0]) / 6, c1y = p1[1] + (p2[1] - p0[1]) / 6;
    const c2x = p2[0] - (p3[0] - p1[0]) / 6, c2y = p2[1] - (p3[1] - p1[1]) / 6;
    line += ` C ${c1x.toFixed(1)} ${c1y.toFixed(1)}, ${c2x.toFixed(1)} ${c2y.toFixed(1)}, ${p2[0].toFixed(1)} ${p2[1].toFixed(1)}`;
  }
  const area = `${line} L ${x(23)} ${y(0)} L ${x(0)} ${y(0)} Z`;
  const grid = [0, .25, .5, .75, 1].map((f) => {
    const v = Math.round(niceMax * f);
    return `<line x1="${padL}" y1="${y(v)}" x2="${W - padR}" y2="${y(v)}" class="chart-grid"/>
      <text x="${padL - 8}" y="${y(v) + 4}" class="chart-axis" text-anchor="end">${v}</text>`;
  }).join("");
  const labels = data.map((d, i) => i % 2 === 0
    ? `<text x="${x(i)}" y="${H - 8}" class="chart-axis" text-anchor="middle">${new Date(d.t).getHours()}:00</text>` : "").join("");
  const dots = data.map((d, i) => `<circle cx="${x(i)}" cy="${y(d.clicks)}" r="9" fill="transparent">
      <title>${new Date(d.t).toLocaleString([], { hour: "2-digit", minute: "2-digit", day: "numeric", month: "short" })} — ${d.clicks} visit${d.clicks === 1 ? "" : "s"}</title></circle>
    ${d.clicks ? `<circle cx="${x(i)}" cy="${y(d.clicks)}" r="3" class="chart-dot"/>` : ""}`).join("");
  return `<svg viewBox="0 0 ${W} ${H}" class="chart-svg" role="img" aria-label="Visits in the last 24 hours">
    <defs><linearGradient id="areaGrad" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0%" stop-color="#38a3d1" stop-opacity=".55"/>
      <stop offset="100%" stop-color="#38a3d1" stop-opacity=".04"/></linearGradient></defs>
    ${grid}<path d="${area}" fill="url(#areaGrad)"/>
    <path d="${line}" fill="none" stroke="#1b6ea8" stroke-width="2.5" stroke-linecap="round"/>
    ${dots}${labels}</svg>`;
}

function donutChart(rows, total) {
  const top = (rows || []).slice(0, 6);
  if (!top.length || !total) return `<p class="hint">No data yet.</p>`;
  const R = 84, C = 2 * Math.PI * R;
  let offset = 0;
  const segs = top.map((r, i) => {
    const frac = r.clicks / total;
    const seg = `<circle cx="110" cy="110" r="${R}" fill="none" stroke="${STAT_COLORS[i % STAT_COLORS.length]}"
      stroke-width="34" stroke-dasharray="${Math.max(0, frac * C - 2)} ${C}"
      stroke-dashoffset="${-offset * C}" transform="rotate(-90 110 110)">
      <title>${esc(r.value)} — ${r.clicks} (${pct(r.clicks, total)}%)</title></circle>`;
    offset += frac;
    return seg;
  }).join("");
  const legend = top.map((r, i) => `<div class="legend-row">
      <span class="legend-dot" style="background:${STAT_COLORS[i % STAT_COLORS.length]}"></span>
      <span class="legend-name">${esc(r.value)}</span>
      <strong>${r.clicks}</strong><span class="hint">${pct(r.clicks, total)}%</span></div>`).join("");
  return `<div class="donut-wrap">
    <svg viewBox="0 0 220 220" class="donut-svg" role="img" aria-label="Referrers chart">
      <circle cx="110" cy="110" r="${R}" fill="none" stroke="#e8f2f8" stroke-width="34"/>${segs}
      <text x="110" y="104" class="donut-num" text-anchor="middle">${total}</text>
      <text x="110" y="128" class="donut-lbl" text-anchor="middle">visits</text></svg>
    <div class="legend">${legend}</div></div>`;
}

function hBars(rows, total, format) {
  const top = (rows || []).slice(0, 7);
  if (!top.length) return `<p class="hint">No data yet.</p>`;
  const max = Math.max(...top.map((r) => r.clicks));
  return top.map((r, i) => `<div class="hbar-row">
      <span class="hbar-name" title="${esc(r.value)}">${esc(format ? format(r.value) : r.value)}</span>
      <div class="hbar-track"><div class="hbar-fill" style="width:${Math.max(2, Math.round(r.clicks / max * 100))}%;
        background:linear-gradient(90deg,${STAT_COLORS[i % STAT_COLORS.length]}99,${STAT_COLORS[i % STAT_COLORS.length]})"></div></div>
      <strong>${r.clicks}</strong><span class="hint hbar-pct">${pct(r.clicks, total)}%</span></div>`).join("");
}

const WORLD_POLYS = [
  [[-168,66],[-140,70],[-125,71],[-110,68],[-95,69],[-85,66],[-80,62],[-78,58],[-65,50],[-60,46],[-70,42],[-74,39],[-76,35],[-80,32],[-81,26],[-84,30],[-89,30],[-94,29],[-97,26],[-97,22],[-94,18],[-90,21],[-87,21],[-88,16],[-83,9],[-79,9],[-83,15],[-90,14],[-95,16],[-102,18],[-105,20],[-110,24],[-114,29],[-117,33],[-122,37],[-124,46],[-130,54],[-145,60],[-160,58]],
  [[-58,64],[-45,60],[-32,68],[-22,70],[-30,80],[-50,80],[-58,76]],
  [[-79,9],[-72,12],[-64,10],[-52,5],[-44,-3],[-35,-8],[-39,-15],[-41,-23],[-48,-28],[-52,-33],[-58,-39],[-65,-41],[-65,-45],[-67,-50],[-69,-54],[-71,-54],[-74,-50],[-73,-44],[-73,-37],[-72,-30],[-70,-20],[-70,-18],[-75,-15],[-77,-12],[-80,-5],[-80,1],[-77,4]],
  [[-17,15],[-16,21],[-13,27],[-9,31],[-6,35],[3,37],[10,37],[11,34],[20,32],[30,31],[34,28],[38,22],[40,15],[43,12],[48,11],[51,12],[48,5],[42,-2],[40,-10],[38,-18],[35,-24],[32,-29],[27,-34],[20,-35],[17,-32],[15,-27],[12,-18],[13,-12],[9,-1],[9,4],[3,6],[-3,5],[-8,5],[-13,8],[-17,12]],
  [[-9,43],[-2,44],[0,46],[-5,48],[0,50],[5,53],[8,55],[10,57],[18,56],[21,59],[24,65],[30,70],[45,68],[60,69],[75,72],[90,75],[105,77],[120,73],[140,72],[160,70],[178,66],[170,60],[158,52],[142,50],[140,42],[135,35],[129,33],[122,31],[120,25],[110,20],[109,13],[106,9],[103,6],[100,8],[98,16],[94,18],[91,22],[87,21],[82,16],[79,10],[76,10],[73,18],[68,23],[61,25],[57,27],[52,26],[50,29],[47,30],[44,29],[43,12],[40,15],[39,21],[35,28],[34,31],[36,36],[30,36],[27,37],[23,36],[19,42],[15,38],[12,44],[7,44],[3,43],[-2,37],[-6,36],[-9,37],[-9,43]],
  [[113,-22],[114,-28],[115,-34],[118,-35],[124,-33],[130,-32],[136,-35],[140,-38],[145,-38],[150,-37],[153,-30],[153,-25],[151,-20],[146,-19],[143,-15],[142,-11],[136,-12],[132,-11],[126,-14],[122,-17],[118,-20]],
  [[167,-45],[172,-41],[174,-37],[176,-38],[174,-41],[169,-46]],
  [[130,31],[133,34],[137,35],[140,36],[141,40],[142,44],[140,42],[139,38],[136,35],[132,33]]
];
function worldMap(byCountry, total) {
  const W = 720, H = 340;
  const px = (lon) => (lon + 180) / 360 * W;
  const py = (lat) => (82 - lat) / 140 * H;
  const land = WORLD_POLYS.map((poly) =>
    `<polygon points="${poly.map(([lon, lat]) => `${px(lon).toFixed(1)},${py(lat).toFixed(1)}`).join(" ")}" class="map-land"/>`).join("");
  const max = Math.max(1, ...(byCountry || []).map((r) => r.clicks));
  const bubbles = (byCountry || []).filter((r) => COUNTRY_CENTROIDS[r.value]).map((r) => {
    const [lat, lon] = COUNTRY_CENTROIDS[r.value];
    const radius = 5 + 13 * Math.sqrt(r.clicks / max);
    return `<circle cx="${px(lon)}" cy="${py(lat)}" r="${radius.toFixed(1)}" class="map-bubble">
        <title>${esc(countryLabel(r.value))} — ${r.clicks} (${pct(r.clicks, total)}%)</title></circle>
      <circle cx="${px(lon)}" cy="${py(lat)}" r="2.4" class="map-dot"/>`;
  }).join("");
  return `<svg viewBox="0 0 ${W} ${H}" class="chart-svg map-svg" role="img" aria-label="Visits by country map">${land}${bubbles}</svg>`;
}

function renderAdvancedStats(s) {
  const total = s.clicks || 0;
  const tracked = (s.byCountry || []).reduce((a, r) => a + r.clicks, 0) || total;
  const updated = new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  const dayRows = (s.clicksByDay || []).slice(-14)
    .map((d) => ({ value: d.day.slice(5), clicks: d.clicks }));
  return `<div class="adv-stats">
    <div class="adv-head">
      <div><div class="adv-title"><strong>${s.clicksLast24h ?? 0}</strong> tracked visits in the last day.</div>
      <div class="hint">Last update at ${updated} · ${total} total clicks · ${s.clicksLast7d ?? 0} in the last 7 days</div></div>
      <span class="badge premium">Live analytics</span>
    </div>
    <div class="stats-grid adv-kpis">
      <div class="stat"><div class="num">${total}</div><div class="lbl">Total clicks</div></div>
      <div class="stat"><div class="num">${s.uniqueVisitors ?? 0}</div><div class="lbl">Unique visitors</div></div>
      <div class="stat"><div class="num">${(s.byCountry || []).filter((r) => r.value !== "Unknown").length}</div><div class="lbl">Countries</div></div>
      <div class="stat"><div class="num">${(s.byReferrer || []).length}</div><div class="lbl">Referrers</div></div>
      <div class="stat"><div class="num">${s.lastClickAt ? new Date(s.lastClickAt).toLocaleDateString() : "—"}</div><div class="lbl">Last click</div></div>
    </div>
    <section class="adv-panel">${areaChart(s.hourly)}</section>
    <div class="adv-two">
      <section class="adv-panel"><h3>Referrers.</h3>${donutChart(s.byReferrer, tracked)}</section>
      <section class="adv-panel"><h3>Browsers.</h3>${hBars(s.byBrowser, tracked)}</section>
    </div>
    <div class="adv-two">
      <section class="adv-panel"><h3>Countries.</h3>${worldMap(s.byCountry, tracked)}
        <div class="map-top">${hBars(s.byCountry, tracked, countryLabel)}</div></section>
      <section class="adv-panel"><h3>Operating systems.</h3>${hBars(s.byOs, tracked)}
        <h3 class="adv-sub">Devices.</h3>${hBars(s.byDevice, tracked)}</section>
    </div>
    <div class="adv-two">
      <section class="adv-panel"><h3>Cities.</h3>${hBars(s.byCity, tracked)}</section>
      <section class="adv-panel"><h3>Campaigns &amp; sources.</h3>
        ${hBars(s.byUtmCampaign, tracked)}${(s.byUtmSource || []).length ? `<h3 class="adv-sub">UTM sources.</h3>${hBars(s.byUtmSource, tracked)}` : ""}</section>
    </div>
    ${dayRows.length > 1 ? `<section class="adv-panel"><h3>Last 14 days.</h3>${hBars(dayRows, tracked)}</section>` : ""}
    ${(s.recentClicks || []).length ? `<section class="adv-panel"><h3>Recent clicks.</h3>
      <div style="overflow-x:auto"><table><thead><tr><th>When</th><th>Where</th><th>Referrer</th><th>Device</th></tr></thead>
      <tbody>${s.recentClicks.slice(0, 10).map((c) => `<tr>
        <td>${new Date(c.at).toLocaleString()}</td>
        <td>${esc([c.city, c.region, c.country ? countryLabel(c.country) : ""].filter(Boolean).join(", ") || "Unknown")}</td>
        <td>${esc(c.referrerHost || "Direct")}</td>
        <td>${esc([c.device, c.browser, c.os].filter(Boolean).join(" · "))}</td></tr>`).join("")}</tbody></table></div></section>`
      : `<p class="hint">No clicks yet — share your short link and visits will appear here in real time.</p>`}
  </div>`;
}

async function viewDashboard() {
  if (!me) { navigate("/login"); return; }
  const premium = isPremium();
  const lock = premium ? "" : "disabled";
  app.innerHTML = `
  <div class="row-between">
    <h1 class="page">My links</h1>
    <span class="badge ${premium ? "premium" : "free"}">${premium ? "⭐ Premium" : "Free plan"}</span>
  </div>
  ${premium ? "" : `<div class="upsell"><strong>You're on the Free plan.</strong>
    Custom aliases, geo redirects, full analytics, QR codes, passwords, bulk shortening
    and API access are Premium. <a href="/pricing"><strong>Upgrade →</strong></a></div>`}

  <section class="card">
    <h2>Create a short link</h2>
    <form id="create-form">
      <label for="c-url">Long URL</label>
      <input id="c-url" type="url" required placeholder="https://example.com/a/very/long/page">
      <label for="c-alias">Custom alias ${premium ? "" : '<span class="badge premium">Premium</span>'}</label>
      <input id="c-alias" ${lock} placeholder="my-promo" maxlength="40">
      <label for="c-title">Title ${premium ? "" : '<span class="badge premium">Premium</span>'}</label>
      <input id="c-title" ${lock} placeholder="June campaign landing page">
      <div class="shorten-row" style="margin-top:6px">
        <div style="flex:1"><label for="c-password">Link password ${premium ? "" : '<span class="badge premium">Premium</span>'}</label>
          <input id="c-password" ${lock} type="text" placeholder="Optional"></div>
        <div style="flex:1"><label for="c-expiry">Expires ${premium ? "" : '<span class="badge premium">Premium</span>'}</label>
          <input id="c-expiry" ${lock} type="date"></div>
        <div style="flex:1"><label for="c-limit">Click limit ${premium ? "" : '<span class="badge premium">Premium</span>'}</label>
          <input id="c-limit" ${lock} type="number" min="1" placeholder="Optional"></div>
      </div>
      <fieldset class="geo-box ${premium ? "" : "locked"}">
        <legend>🌍 Geo redirects ${premium ? "" : '<span class="badge premium">Premium</span>'}</legend>
        <p class="hint">Send visitors from a country, region or city to a different link.
           Most specific match wins: city → region → country.</p>
        <div id="geo-rules"></div>
        <button type="button" id="add-geo" ${lock}>+ Add geo rule</button>
      </fieldset>
      <fieldset class="geo-box ${premium ? "" : "locked"}">
        <legend>📱 Device redirects ${premium ? "" : '<span class="badge premium">Premium</span>'}</legend>
        <label>Android destination</label><input id="c-android" ${lock} type="url" placeholder="https://play.google.com/…">
        <label>iPhone / iOS destination</label><input id="c-ios" ${lock} type="url" placeholder="https://apps.apple.com/…">
        <label>Desktop destination</label><input id="c-desktop" ${lock} type="url" placeholder="https://example.com/desktop">
        <label style="display:flex;gap:8px;align-items:center;margin-top:10px">
          <input id="c-inapp" type="checkbox" style="width:auto"> Show “open in Chrome/Safari” page inside in-app browsers (Instagram, TikTok…)</label>
      </fieldset>
      <fieldset class="geo-box ${premium ? "" : "locked"}">
        <legend>🔀 A/B rotation & custom domain ${premium ? "" : '<span class="badge premium">Premium</span>'}</legend>
        <label>Variant B destination</label><input id="c-ab-url" ${lock} type="url" placeholder="https://example.com/variant-b">
        <label>% of clicks to variant B</label><input id="c-ab-weight" ${lock} type="number" min="0" max="100" value="50">
        <label>Custom domain <span class="optional">(verified domains only — manage below)</span></label>
        <input id="c-domain" ${lock} placeholder="go.yourbrand.com">
      </fieldset>
      <div id="create-msg"></div>
      <button class="primary" style="margin-top:18px;padding:13px 26px">Shorten link</button>
    </form>
    ${premium ? `<hr style="border:0;border-top:1px solid var(--line);margin:24px 0">
    <h3>⚡ Bulk shorten</h3>
    <textarea id="bulk-urls" rows="4" placeholder="One URL per line (up to 100)"></textarea>
    <div id="bulk-msg"></div>
    <button id="bulk-btn" style="margin-top:10px">Shorten all</button>` : ""}
  </section>

  <section class="card">
    <div class="row-between"><h2>Your links</h2>
      <input id="link-search" type="search" placeholder="Search links…" style="max-width:260px"></div>
    <div id="links-area"><p class="hint">Loading…</p></div>
  </section>

  ${premium ? `<section class="card">
    <h2>🌐 Custom domains</h2>
    <p class="hint">Use your own domain (e.g. go.yourbrand.com) for branded short links.
      Add the domain, publish the TXT record we give you to prove ownership, verify,
      then point the domain at SnipLink with a CNAME to sniplink.xyz. Final activation
      on Cloudflare (custom hostname) may also be required before links resolve on it.</p>
    <div id="domains-area"><p class="hint">Loading…</p></div>
    <form id="domain-form"><label>Domain</label>
      <input id="domain-input" placeholder="go.yourbrand.com" required>
      <div id="domain-msg"></div>
      <button class="primary" style="margin-top:12px">Add domain</button></form>
  </section>
  <section class="card">
    <h2>🔗 Link-in-bio page</h2>
    <p class="hint">Publish your chosen links at sniplink.xyz/bio/yourname.</p>
    <form id="bio-form">
      <label>Username</label><input id="bio-username" placeholder="yourname" required>
      <label>Page title</label><input id="bio-title" placeholder="Your name / brand">
      <label>Bio text</label><input id="bio-text" placeholder="What you do, in one line">
      <label>Link aliases to show <span class="optional">(comma-separated, in order)</span></label>
      <input id="bio-links" placeholder="promo, shop, whatsapp">
      <div id="bio-msg"></div>
      <button class="primary" style="margin-top:12px">Save bio page</button>
    </form>
  </section>
  <section class="card">
    <h2>🔑 API access</h2>
    <p class="hint">Create links from your own tools:
      <code>POST /api/links</code> with header <code>x-api-key: YOUR_KEY</code></p>
    <div id="api-keys"></div>
    <div class="actions" style="margin-top:12px">
      <button id="new-key">Generate API key</button>
    </div>
    <div id="key-msg"></div>
  </section>` : ""}`;

  document.getElementById("add-geo")?.addEventListener("click", () =>
    document.getElementById("geo-rules").appendChild(geoRuleRow()));

  document.getElementById("create-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const msg = document.getElementById("create-msg");
    const body = { url: document.getElementById("c-url").value };
    if (premium) {
      const alias = document.getElementById("c-alias").value.trim();
      const title = document.getElementById("c-title").value.trim();
      const password = document.getElementById("c-password").value;
      const expiry = document.getElementById("c-expiry").value;
      const limit = document.getElementById("c-limit").value;
      if (alias) body.alias = alias;
      if (title) body.title = title;
      if (password) body.password = password;
      if (expiry) body.expiresAt = expiry;
      if (limit) body.clickLimit = Number(limit);
      const geo = collectGeoRules();
      if (geo.length) body.geoRedirects = geo;
      const device = {};
      if (document.getElementById("c-android").value) device.android = document.getElementById("c-android").value;
      if (document.getElementById("c-ios").value) device.ios = document.getElementById("c-ios").value;
      if (document.getElementById("c-desktop").value) device.desktop = document.getElementById("c-desktop").value;
      if (Object.keys(device).length) body.deviceRedirects = device;
      if (document.getElementById("c-ab-url").value) {
        body.abVariantUrl = document.getElementById("c-ab-url").value;
        body.abWeight = Number(document.getElementById("c-ab-weight").value || 50);
      }
      if (document.getElementById("c-domain").value.trim())
        body.customDomain = document.getElementById("c-domain").value.trim();
      body.openInBrowser = document.getElementById("c-inapp").checked;
    }
    if (!premium) body.openInBrowser = document.getElementById("c-inapp")?.checked || false;
    try {
      const { link } = await api("/api/links", { method: "POST", body });
      msg.innerHTML = `<div class="result">Created:
        <a href="${esc(link.shortUrl)}" target="_blank" rel="noopener">${esc(link.shortUrl)}</a></div>`;
      e.target.reset();
      document.getElementById("geo-rules").innerHTML = "";
      loadMyLinks();
    } catch (err) { msg.innerHTML = errorBox(err.message); }
  });

  document.getElementById("bulk-btn")?.addEventListener("click", async () => {
    const msg = document.getElementById("bulk-msg");
    const urls = document.getElementById("bulk-urls").value
      .split("\n").map((s) => s.trim()).filter(Boolean);
    try {
      const data = await api("/api/bulk", { method: "POST", body: { urls } });
      msg.innerHTML = `<div class="result">${data.links.map((l) =>
        `<div><a href="${esc(l.shortUrl)}" target="_blank" rel="noopener">${esc(l.shortUrl)}</a>
         <span class="hint">→ ${esc(l.url)}</span></div>`).join("")}
        ${data.errors.map((e) => `<div class="error">${esc(e.url)}: ${esc(e.error)}</div>`).join("")}</div>`;
      loadMyLinks();
    } catch (err) { msg.innerHTML = errorBox(err.message); }
  });

  document.getElementById("link-search").addEventListener("input", loadMyLinks);
  loadMyLinks();
  if (premium) { loadApiKeys(); loadDomains(); loadBio(); }
}

async function loadMyLinks() {
  const area = document.getElementById("links-area");
  if (!area) return;
  const q = (document.getElementById("link-search")?.value || "").toLowerCase();
  try {
    const { links } = await api("/api/my/links");
    const shown = links.filter((l) => !q ||
      l.alias.includes(q) || l.url.toLowerCase().includes(q) ||
      (l.title || "").toLowerCase().includes(q));
    if (!shown.length) {
      area.innerHTML = `<p class="hint">${links.length
        ? "No links match your search." : "No links yet — create your first one above."}</p>`;
      return;
    }
    area.innerHTML = `<div style="overflow-x:auto"><table>
      <thead><tr><th>Short link</th><th>Destination</th><th>Clicks</th>
      <th>Created</th><th>Actions</th></tr></thead><tbody>
      ${shown.map((l) => `<tr>
        <td><a href="${esc(l.shortUrl)}" target="_blank" rel="noopener">/${esc(l.alias)}</a>
          ${l.banned ? '<span class="badge banned">Banned</span>' : ""}
          ${l.hasPassword ? "🔒" : ""}${l.geoRedirects.length ? " 🌍" : ""}
          ${l.title ? `<div class="dest">${esc(l.title)}</div>` : ""}</td>
        <td><div class="dest">${esc(l.url)}</div></td>
        <td><strong>${l.clicks}</strong></td>
        <td>${new Date(l.createdAt).toLocaleDateString()}</td>
        <td><div class="actions">
          <button class="small" data-copy="${esc(l.shortUrl)}">Copy</button>
          <button class="small" data-stats="${esc(l.alias)}">📊 Stats</button>
          ${isPremium() ? `<button class="small" data-qr="${esc(l.alias)}">QR</button>
          <button class="small" data-edit="${esc(l.alias)}">Edit</button>` : ""}
          <button class="small danger" data-delete="${esc(l.alias)}">Delete</button>
        </div></td></tr>
        <tr id="detail-${esc(l.alias)}" hidden><td colspan="5"></td></tr>`).join("")}
      </tbody></table></div>`;

    area.querySelectorAll("[data-copy]").forEach((b) =>
      b.addEventListener("click", () => {
        navigator.clipboard.writeText(b.dataset.copy).catch(() => {});
        b.textContent = "Copied ✓";
      }));
    area.querySelectorAll("[data-delete]").forEach((b) =>
      b.addEventListener("click", async () => {
        if (!confirm(`Delete /${b.dataset.delete}? This can't be undone.`)) return;
        await api(`/api/my/links/${b.dataset.delete}`, { method: "DELETE" });
        loadMyLinks();
      }));
    area.querySelectorAll("[data-stats]").forEach((b) =>
      b.addEventListener("click", () => toggleStats(b.dataset.stats)));
    area.querySelectorAll("[data-qr]").forEach((b) =>
      b.addEventListener("click", () => {
        const row = document.getElementById(`detail-${b.dataset.qr}`);
        row.hidden = !row.hidden;
        row.firstElementChild.innerHTML =
          `<img class="qr" alt="QR code" src="/api/qr/${encodeURIComponent(b.dataset.qr)}">
           <p class="hint">Right-click / long-press to save the QR code.</p>`;
      }));
    area.querySelectorAll("[data-edit]").forEach((b) =>
      b.addEventListener("click", () => toggleEdit(b.dataset.edit, links)));
  } catch (err) { area.innerHTML = errorBox(err.message); }
}

async function toggleStats(alias) {
  const row = document.getElementById(`detail-${alias}`);
  if (!row.hidden) { row.hidden = true; return; }
  row.hidden = false;
  row.firstElementChild.innerHTML = "<p class='hint'>Loading stats…</p>";
  try {
    const s = await api(`/api/my/links/${alias}/stats`);
    if (!isPremium()) {
      row.firstElementChild.innerHTML = `
        <div class="stats-grid">
          <div class="stat"><div class="num">${s.clicks}</div><div class="lbl">Total clicks</div></div>
          <div class="stat"><div class="num">${s.lastClickAt
            ? new Date(s.lastClickAt).toLocaleDateString() : "—"}</div>
            <div class="lbl">Last click</div></div>
        </div>
        <div class="upsell">⭐ <strong>Premium analytics</strong> shows country, city,
          referrer, UTM campaign, device and daily trends.
          <a href="/pricing"><strong>Upgrade →</strong></a></div>`;
      return;
    }
    row.firstElementChild.innerHTML = renderAdvancedStats(s);
  } catch (err) { row.firstElementChild.innerHTML = errorBox(err.message); }
}

function toggleEdit(alias, links) {
  const link = links.find((l) => l.alias === alias);
  const row = document.getElementById(`detail-${alias}`);
  if (!row.hidden && row.dataset.mode === "edit") { row.hidden = true; return; }
  row.hidden = false; row.dataset.mode = "edit";
  row.firstElementChild.innerHTML = `
    <form id="edit-${alias}">
      <label>Destination URL (default for everyone else)</label>
      <input name="url" value="${esc(link.url)}" required>
      <label>Title</label>
      <input name="title" value="${esc(link.title || "")}">
      <fieldset class="geo-box">
        <legend>🌍 Geo redirects</legend>
        <p class="hint">Send visitors from a country, region or city to a different
          destination. Most specific match wins: city → region → country → default.</p>
        <div id="edit-geo-${alias}"></div>
        <button type="button" class="small" id="edit-add-geo-${alias}">+ Add geo rule</button>
      </fieldset>
      <label>Password <span class="optional">(leave blank to keep, type REMOVE to clear)</span></label>
      <input name="password" placeholder="${link.hasPassword ? "Currently password protected" : "No password"}">
      <label>Expiry date <span class="optional">(optional)</span></label>
      <input name="expiresAt" type="date" value="${link.expiresAt ? new Date(link.expiresAt).toISOString().slice(0, 10) : ""}">
      <label>Click limit <span class="optional">(optional)</span></label>
      <input name="clickLimit" type="number" min="1" value="${link.clickLimit || ""}">
      <label>Android destination</label>
      <input name="android" value="${esc(link.deviceRedirects?.android || "")}">
      <label>iPhone / iOS destination</label>
      <input name="ios" value="${esc(link.deviceRedirects?.ios || "")}">
      <label>Desktop destination</label>
      <input name="desktop" value="${esc(link.deviceRedirects?.desktop || "")}">
      <label>A/B variant B destination</label>
      <input name="abVariantUrl" value="${esc(link.abVariantUrl || "")}">
      <label>% of clicks to variant B</label>
      <input name="abWeight" type="number" min="0" max="100" value="${link.abWeight ?? 50}">
      <label>Custom domain <span class="optional">(verified, blank for sniplink.xyz)</span></label>
      <input name="customDomain" value="${esc(link.customDomain || "")}">
      <label style="display:flex;gap:8px;align-items:center">
        <input name="openInBrowser" type="checkbox" style="width:auto" ${link.openInBrowser ? "checked" : ""}>
        Show “open in Chrome/Safari” page in in-app browsers</label>
      ${link.health ? `<p class="hint">Destination health: <strong>${esc(link.health.status)}</strong>${link.health.httpStatus ? ` (HTTP ${link.health.httpStatus})` : ""}, checked ${new Date(link.health.checkedAt).toLocaleString()}</p>` : ""}
      <div id="edit-msg-${alias}"></div>
      <button class="primary" style="margin-top:14px">Save changes</button>
    </form>`;
  const geoBox = document.getElementById(`edit-geo-${alias}`);
  (link.geoRedirects || []).forEach((g) => geoBox.appendChild(geoRuleRow(g)));
  document.getElementById(`edit-add-geo-${alias}`).addEventListener("click", () =>
    geoBox.appendChild(geoRuleRow()));
  document.getElementById(`edit-${alias}`).addEventListener("submit", async (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    const device = {};
    for (const k of ["android", "ios", "desktop"])
      if (fd.get(k)) device[k] = fd.get(k);
    const body = { url: fd.get("url"), title: fd.get("title"),
      geoRedirects: collectGeoRules(geoBox),
      deviceRedirects: device,
      abVariantUrl: fd.get("abVariantUrl") || null,
      abWeight: Number(fd.get("abWeight") || 50),
      customDomain: fd.get("customDomain") || null,
      openInBrowser: !!fd.get("openInBrowser"),
      expiresAt: fd.get("expiresAt") || null,
      clickLimit: fd.get("clickLimit") ? Number(fd.get("clickLimit")) : null };
    const pw = fd.get("password");
    if (pw === "REMOVE") body.password = "";
    else if (pw) body.password = pw;
    try {
      await api(`/api/my/links/${alias}`, { method: "PATCH", body });
      loadMyLinks();
    } catch (err) {
      document.getElementById(`edit-msg-${alias}`).innerHTML = errorBox(err.message);
    }
  });
}


async function loadDomains() {
  const area = document.getElementById("domains-area");
  if (!area) return;
  try {
    const { domains } = await api("/api/domains");
    area.innerHTML = domains.length ? domains.map((d) => `
      <div class="row-between" style="padding:8px 0;border-bottom:1px solid var(--line)">
        <span><strong>${esc(d.domain)}</strong>
        ${d.verified ? '<span class="badge premium">Verified ✓</span>' : '<span class="badge free">Pending TXT</span>'}
        ${d.verified ? "" : `<span class="hint" style="display:block">TXT <code>_sniplink.${esc(d.domain)}</code> = <code>sniplink-verify=${esc(d.token)}</code></span>`}
        </span>
        <span class="actions">
          ${d.verified ? "" : `<button class="small" data-verify-domain="${esc(d.domain)}">Verify</button>`}
          <button class="small danger" data-delete-domain="${esc(d.domain)}">Remove</button>
        </span></div>`).join("")
      : "<p class='hint'>No custom domains yet.</p>";
    area.querySelectorAll("[data-verify-domain]").forEach((b) =>
      b.addEventListener("click", async () => {
        const r = await api(`/api/domains/${b.dataset.verifyDomain}/verify`, { method: "POST" });
        alert(r.message); loadDomains();
      }));
    area.querySelectorAll("[data-delete-domain]").forEach((b) =>
      b.addEventListener("click", async () => {
        if (!confirm(`Remove ${b.dataset.deleteDomain}?`)) return;
        await api(`/api/domains/${b.dataset.deleteDomain}`, { method: "DELETE" });
        loadDomains();
      }));
  } catch (err) { area.innerHTML = errorBox(err.message); }
  document.getElementById("domain-form")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const msg = document.getElementById("domain-msg");
    try {
      const r = await api("/api/domains", { method: "POST",
        body: { domain: document.getElementById("domain-input").value } });
      msg.innerHTML = `<div class="result">Add TXT record <code>${esc(r.instructions.txt.name)}</code>
        = <code>${esc(r.instructions.txt.value)}</code>, then click Verify.
        Also add CNAME <code>${esc(r.instructions.cname.name)}</code> → <code>sniplink.xyz</code>.</div>`;
      loadDomains();
    } catch (err) { msg.innerHTML = errorBox(err.message); }
  });
}
async function loadBio() {
  try {
    const b = await api("/api/bio");
    if (b.username) document.getElementById("bio-username").value = b.username;
    if (b.bioTitle) document.getElementById("bio-title").value = b.bioTitle;
    if (b.bioText) document.getElementById("bio-text").value = b.bioText;
    if (b.bioLinks?.length) document.getElementById("bio-links").value = b.bioLinks.join(", ");
    if (b.bioUrl) document.getElementById("bio-msg").innerHTML =
      `<p class="hint">Your page: <a href="${esc(b.bioUrl)}" target="_blank" rel="noopener">${esc(b.bioUrl)}</a></p>`;
  } catch {}
  document.getElementById("bio-form")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const msg = document.getElementById("bio-msg");
    try {
      const r = await api("/api/bio", { method: "POST", body: {
        username: document.getElementById("bio-username").value,
        bioTitle: document.getElementById("bio-title").value,
        bioText: document.getElementById("bio-text").value,
        bioLinks: document.getElementById("bio-links").value.split(",").map((s) => s.trim()).filter(Boolean),
      } });
      msg.innerHTML = `<p class="success">Saved ✓ <a href="${esc(r.bioUrl)}" target="_blank" rel="noopener">${esc(r.bioUrl)}</a></p>`;
    } catch (err) { msg.innerHTML = errorBox(err.message); }
  });
}
async function loadApiKeys() {
  const area = document.getElementById("api-keys");
  if (!area) return;
  try {
    const { keys } = await api("/api/api-keys");
    area.innerHTML = keys.length
      ? `<table><thead><tr><th>Label</th><th>Created</th><th></th></tr></thead><tbody>
         ${keys.map((k) => `<tr><td>${esc(k.label)}</td>
           <td>${new Date(k.createdAt).toLocaleDateString()}</td>
           <td><button class="small danger" data-revoke="${esc(k.id)}">Revoke</button></td></tr>`).join("")}
         </tbody></table>`
      : "<p class='hint'>No API keys yet.</p>";
    area.querySelectorAll("[data-revoke]").forEach((b) =>
      b.addEventListener("click", async () => {
        await api(`/api/api-keys/${b.dataset.revoke}`, { method: "DELETE" });
        loadApiKeys();
      }));
  } catch (err) { area.innerHTML = errorBox(err.message); }
  document.getElementById("new-key")?.addEventListener("click", async () => {
    const { key } = await api("/api/api-keys", { method: "POST", body: {} });
    document.getElementById("key-msg").innerHTML =
      `<div class="result">Your API key (copy it now):<br><code>${esc(key)}</code></div>`;
    loadApiKeys();
  });
}

// ---------- admin ----------
async function viewAdmin() {
  if (!me) { navigate("/login"); return; }
  if (me.role !== "admin") {
    app.innerHTML = `<section class="card narrow">${errorBox("Admins only.")}</section>`;
    return;
  }
  app.innerHTML = `<h1 class="page">🛡️ Admin panel</h1>
    <div id="admin-overview"><p class="hint">Loading…</p></div>
    <div class="tabs">
      <button id="tab-users" class="active">Users</button>
      <button id="tab-links">Links</button>
      <button id="tab-abuse">Abuse reports</button>
    </div>
    <section class="card"><div id="admin-area"></div></section>`;

  try {
    const o = await api("/api/admin/overview");
    document.getElementById("admin-overview").innerHTML = `
      <div class="stats-grid">
        <div class="stat"><div class="num">${o.users}</div><div class="lbl">Users</div></div>
        <div class="stat"><div class="num">${o.premiumUsers}</div><div class="lbl">Premium users</div></div>
        <div class="stat"><div class="num">${o.links}</div><div class="lbl">Links</div></div>
        <div class="stat"><div class="num">${o.totalClicks}</div><div class="lbl">Total clicks</div></div>
        <div class="stat"><div class="num">${o.bannedUsers + o.bannedLinks}</div><div class="lbl">Banned (users+links)</div></div>
      </div>
      ${o.payments.length ? `<section class="card"><h2>Recent payments</h2>
        <table><thead><tr><th>When</th><th>User</th><th>Plan</th><th>Amount</th><th>Via</th></tr></thead>
        <tbody>${o.payments.map((p) => `<tr>
          <td>${new Date(p.at).toLocaleString()}</td><td>${esc(p.email)}</td>
          <td>${esc(p.plan)}</td><td>${p.currency === "NGN" ? "₦" : "$"}${Number(p.amount).toLocaleString()}</td>
          <td>${esc(p.provider)}</td></tr>`).join("")}</tbody></table></section>` : ""}`;
  } catch (err) {
    document.getElementById("admin-overview").innerHTML = errorBox(err.message);
  }

  const showUsers = async () => {
    document.getElementById("tab-users").classList.add("active");
    document.getElementById("tab-links").classList.remove("active");
    const area = document.getElementById("admin-area");
    area.innerHTML = "<p class='hint'>Loading users…</p>";
    const { users } = await api("/api/admin/users");
    area.innerHTML = `<div style="overflow-x:auto"><table>
      <thead><tr><th>User</th><th>Plan</th><th>Links</th><th>Clicks</th>
      <th>Joined</th><th>Actions</th></tr></thead><tbody>
      ${users.map((u) => `<tr>
        <td><strong>${esc(u.name)}</strong>
          ${u.role === "admin" ? '<span class="badge admin">Admin</span>' : ""}
          ${u.banned ? '<span class="badge banned">Banned</span>' : ""}
          <div class="dest">${esc(u.email)}</div></td>
        <td><span class="badge ${u.plan === "premium" ? "premium" : "free"}">${u.plan}</span>
          ${u.planExpiresAt ? `<div class="dest">until ${new Date(u.planExpiresAt).toLocaleDateString()}</div>` : ""}</td>
        <td>${u.linkCount}</td><td>${u.totalClicks}</td>
        <td>${new Date(u.createdAt).toLocaleDateString()}</td>
        <td><div class="actions">
          ${u.plan === "premium"
            ? `<button class="small" data-act="revoke-premium" data-id="${u.id}">Revoke premium</button>`
            : `<button class="small" data-act="grant-premium" data-id="${u.id}">Grant premium</button>`}
          ${u.role !== "admin" ? (u.banned
            ? `<button class="small" data-act="unban" data-id="${u.id}">Unban</button>`
            : `<button class="small danger" data-act="ban" data-id="${u.id}">Ban user</button>`) : ""}
        </div></td></tr>`).join("")}
      </tbody></table></div>`;
    area.querySelectorAll("[data-act]").forEach((b) =>
      b.addEventListener("click", async () => {
        if (b.dataset.act === "ban" && !confirm("Ban this user? Their links stop working and they're logged out.")) return;
        await api(`/api/admin/users/${b.dataset.id}/${b.dataset.act}`, { method: "POST" });
        viewAdmin();
      }));
  };

  const showLinks = async () => {
    document.getElementById("tab-links").classList.add("active");
    document.getElementById("tab-users").classList.remove("active");
    const area = document.getElementById("admin-area");
    area.innerHTML = "<p class='hint'>Loading links…</p>";
    const { links } = await api("/api/admin/links");
    area.innerHTML = `
      <input id="link-search" type="search" placeholder="🔎 Search alias, destination or owner…"
        style="margin-bottom:12px">
      <div style="overflow-x:auto"><table>
      <thead><tr><th>Short link</th><th>Destination</th><th>Owner</th>
      <th>Clicks</th><th>Actions</th></tr></thead><tbody id="link-rows">
      ${links.map((l) => `<tr data-search="${esc((l.alias + " " + l.url + " " + l.ownerEmail).toLowerCase())}">
        <td><a href="${esc(l.shortUrl)}" target="_blank" rel="noopener">/${esc(l.alias)}</a>
          ${l.banned ? '<span class="badge banned">Banned</span>' : ""}
          ${l.hasPassword ? ' 🔒' : ""}</td>
        <td><div class="dest">${esc(l.url)}</div></td>
        <td>${esc(l.ownerEmail)}</td><td>${l.clicks}</td>
        <td><div class="actions">
          <button class="small" data-link-view="${esc(l.alias)}">View / Stats</button>
          <button class="small" data-link-edit="${esc(l.alias)}">Edit</button>
          ${l.banned
            ? `<button class="small" data-link-act="unban" data-alias="${esc(l.alias)}">Unban</button>`
            : `<button class="small danger" data-link-act="ban" data-alias="${esc(l.alias)}">Ban</button>`}
          <button class="small danger" data-link-delete="${esc(l.alias)}">Delete</button>
        </div></td></tr>`).join("")}
      </tbody></table></div>
      <div id="link-detail"></div>`;
    document.getElementById("link-search").addEventListener("input", (e) => {
      const q = e.target.value.toLowerCase();
      area.querySelectorAll("#link-rows tr").forEach((r) =>
        r.style.display = r.dataset.search.includes(q) ? "" : "none");
    });
    area.querySelectorAll("[data-link-act]").forEach((b) =>
      b.addEventListener("click", async () => {
        await api(`/api/admin/links/${b.dataset.alias}/${b.dataset.linkAct}`, { method: "POST" });
        showLinks();
      }));
    area.querySelectorAll("[data-link-delete]").forEach((b) =>
      b.addEventListener("click", async () => {
        if (!confirm(`Delete /${b.dataset.linkDelete} permanently?`)) return;
        await api(`/api/admin/links/${b.dataset.linkDelete}`, { method: "DELETE" });
        showLinks();
      }));
    area.querySelectorAll("[data-link-view]").forEach((b) =>
      b.addEventListener("click", () => showLinkDetail(b.dataset.linkView, false)));
    area.querySelectorAll("[data-link-edit]").forEach((b) =>
      b.addEventListener("click", () => showLinkDetail(b.dataset.linkEdit, true)));
  };

  const barList = (title, rows) => {
    if (!rows || !rows.length) return "";
    const max = Math.max(...rows.map((r) => r.clicks), 1);
    return `<h3>${title}</h3>` + rows.slice(0, 8).map((r) => `
      <div class="bar-row"><span>${esc(r.value)}</span>
      <span class="bar-track"><span class="bar-fill" style="display:block;width:${Math.round(r.clicks / max * 100)}%"></span></span>
      <span>${r.clicks}</span></div>`).join("");
  };

  const showLinkDetail = async (alias, edit) => {
    const box = document.getElementById("link-detail");
    box.innerHTML = "<p class='hint'>Loading link…</p>";
    try {
      const { link: l, stats: st } = await api(`/api/admin/links/${alias}`);
      box.innerHTML = `
      <section class="card" style="margin-top:18px">
        <div class="row-between"><h2>/${esc(l.alias)} ${l.banned ? '<span class="badge banned">Banned</span>' : ""}</h2>
        <button class="small" id="detail-close">Close ✕</button></div>
        <p><a href="${esc(l.shortUrl)}" target="_blank" rel="noopener">${esc(l.shortUrl)}</a>
        → <span style="word-break:break-all">${esc(l.url)}</span></p>
        <p class="hint">Owner: <strong>${esc(l.ownerName || "")} ${esc(l.ownerEmail)}</strong> ·
          Created ${new Date(l.createdAt).toLocaleString()} ·
          ${l.hasPassword ? "🔒 Password protected · " : ""}
          ${l.expiresAt ? "Expires " + new Date(l.expiresAt).toLocaleDateString() + " · " : ""}
          ${l.clickLimit ? "Click limit " + l.clickLimit : ""}</p>
        ${renderAdvancedStats(st)}
        <h3 style="margin-top:22px">✏️ Edit this link</h3>
        <form id="admin-edit-form">
          <label>Destination URL</label>
          <input id="ae-url" type="url" required value="${esc(l.url)}">
          <label>Alias (rename)</label>
          <div class="alias-row"><span class="alias-prefix">sniplink.xyz/</span>
            <input id="ae-alias" value="${esc(l.alias)}" pattern="[A-Za-z0-9][A-Za-z0-9_-]{1,39}"></div>
          <label>Title</label>
          <input id="ae-title" value="${esc(l.title || "")}" placeholder="Optional title">
          <label>Password <span class="optional">(leave blank to keep, type REMOVE to clear)</span></label>
          <input id="ae-password" type="text" placeholder="${l.hasPassword ? "Currently password protected" : "No password"}">
          <label>Expiry date <span class="optional">(optional)</span></label>
          <input id="ae-expiry" type="date" value="${l.expiresAt ? new Date(l.expiresAt).toISOString().slice(0, 10) : ""}">
          <label>Click limit <span class="optional">(optional)</span></label>
          <input id="ae-limit" type="number" min="1" value="${l.clickLimit || ""}">
          <label>Geo redirects <span class="optional">(one per line: NG=https://… or NG/Lagos State/Lagos=https://…)</span></label>
          <textarea id="ae-geo" rows="3" placeholder="NG=https://example.ng&#10;GH=https://example.com.gh">${esc((l.geoRedirects || []).map((g) => `${[g.country, g.region, g.city].filter(Boolean).join("/")}=${g.url}`).join("\n"))}</textarea>
          <div class="actions" style="margin-top:14px">
            <button class="primary" type="submit">Save changes</button>
            <button type="button" class="danger" id="ae-delete">Delete link</button>
          </div>
          <div id="ae-msg"></div>
        </form>
      </section>`;
      box.scrollIntoView({ behavior: "smooth" });
      document.getElementById("detail-close").addEventListener("click", () => box.innerHTML = "");
      if (edit) document.getElementById("ae-url").focus();
      document.getElementById("ae-delete").addEventListener("click", async () => {
        if (!confirm(`Delete /${l.alias} permanently?`)) return;
        await api(`/api/admin/links/${l.alias}`, { method: "DELETE" });
        showLinks();
      });
      document.getElementById("admin-edit-form").addEventListener("submit", async (e) => {
        e.preventDefault();
        const msg = document.getElementById("ae-msg");
        const geo = document.getElementById("ae-geo").value.split("\n").map((s) => s.trim()).filter(Boolean)
          .map((line) => {
            const i = line.indexOf("=");
            const key = line.slice(0, i).trim(), url = line.slice(i + 1).trim();
            const [country, region, city] = key.split("/").map((x) => x && x.trim());
            const rule = { country: (country || "").toUpperCase(), url };
            if (region) rule.region = region;
            if (city) rule.city = city;
            return rule;
          });
        const pw = document.getElementById("ae-password").value;
        const body = {
          url: document.getElementById("ae-url").value.trim(),
          newAlias: document.getElementById("ae-alias").value.trim().toLowerCase(),
          title: document.getElementById("ae-title").value.trim() || null,
          expiresAt: document.getElementById("ae-expiry").value || null,
          clickLimit: document.getElementById("ae-limit").value ? Number(document.getElementById("ae-limit").value) : null,
          geoRedirects: geo,
        };
        if (pw === "REMOVE") body.password = "";
        else if (pw) body.password = pw;
        try {
          const { link } = await api(`/api/admin/links/${l.alias}`, { method: "PATCH", body });
          msg.innerHTML = `<p class="success">Saved ✓ — now sniplink.xyz/${esc(link.alias)}</p>`;
          setTimeout(showLinks, 900);
        } catch (err) { msg.innerHTML = errorBox(err.message); }
      });
    } catch (err) { box.innerHTML = errorBox(err.message); }
  };

  const showAbuse = async () => {
    document.getElementById("tab-abuse").classList.add("active");
    document.getElementById("tab-users").classList.remove("active");
    document.getElementById("tab-links").classList.remove("active");
    const area = document.getElementById("admin-area");
    const { reports } = await api("/api/admin/abuse-reports");
    area.innerHTML = reports.length ? `<div style="overflow-x:auto"><table>
      <thead><tr><th>When</th><th>Reported link</th><th>Reason</th><th>Details</th><th>Reporter</th></tr></thead>
      <tbody>${reports.map((r) => `<tr><td>${new Date(r.createdAt).toLocaleString()}</td>
        <td><div class="dest">${esc(r.url)}</div></td><td>${esc(r.reason)}</td>
        <td><div class="dest">${esc(r.details || "")}</div></td>
        <td>${esc(r.email || "—")}</td></tr>`).join("")}</tbody></table></div>`
      : "<p class='hint'>No abuse reports yet.</p>";
  };
  document.getElementById("tab-users").addEventListener("click", showUsers);
  document.getElementById("tab-links").addEventListener("click", showLinks);
  document.getElementById("tab-abuse").addEventListener("click", showAbuse);
  showUsers();
}

// ---------- router ----------
function route() {
  let path = location.pathname;
  let params = new URLSearchParams(location.search);
  if (location.hash.startsWith("#/")) {
    const [hashPath, query] = location.hash.slice(1).split("?");
    path = hashPath;
    params = new URLSearchParams(query || "");
    history.replaceState(null, "", path + (query ? "?" + query : ""));
  }
  document.title = path === "/pricing" ? "Pricing — SnipLink"
    : path === "/features" ? "Features — SnipLink"
    : "SnipLink — Free URL Shortener with Premium Geo Redirects & Analytics";
  window.scrollTo(0, 0);
  if (path === "/" || path === "") return viewHome();
  if (path === "/features") return viewFeatures();
  if (path === "/pricing") return viewPricing();
  if (path === "/signup") return viewSignup();
  if (path === "/login") return viewLogin();
  if (path === "/forgot") return viewForgot();
  if (path === "/reset") return viewReset(params);
  if (path === "/dashboard") return viewDashboard();
  if (path === "/admin") return viewAdmin();
  if (path === "/checkout-success") return viewCheckoutSuccess(params);
  return viewHome();
}

// Instant-link redirect for static hosting (GitHub Pages): /?r=<encoded>
(function instantRedirect() {
  const encoded = new URLSearchParams(location.search).get("r");
  if (!encoded) return;
  try {
    const b64 = encoded.replaceAll("-", "+").replaceAll("_", "/");
    const data = JSON.parse(decodeURIComponent(escape(atob(b64))));
    if (/^https?:\/\//i.test(data.u)) location.replace(data.u);
  } catch { /* show the app */ }
})();

window.addEventListener("hashchange", route);
loadMe().then(route);
