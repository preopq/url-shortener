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
  closeNav();
  history.pushState(null, "", path);
  route();
}
document.addEventListener("click", (e) => {
  const a = e.target.closest && e.target.closest('a[href^="/"]');
  if (!a || a.target === "_blank") return;
  const path = a.getAttribute("href");
  if (/^\/(pricing|features|login|signup|forgot|reset|dashboard|create|tools|settings|admin|checkout-success)(\?|$)/.test(path) || path === "/") {
    e.preventDefault();
    navigate(path);
  }
});
window.addEventListener("popstate", () => route());

// Bearer-token fallback: iOS Safari may drop the session cookie, so the
// session token is also kept in localStorage and sent as
// Authorization: Bearer on every API call (cookie still sent too).
const SESSION_TOKEN_KEY = "sniplink-session-token";
function getSessionToken() {
  try { return localStorage.getItem(SESSION_TOKEN_KEY) || ""; }
  catch { return ""; }
}
function storeSessionToken(token) {
  if (!/^[a-f0-9]{64}$/i.test(String(token || ""))) return;
  try { localStorage.setItem(SESSION_TOKEN_KEY, token); } catch {}
}
function clearSessionToken() {
  try { localStorage.removeItem(SESSION_TOKEN_KEY); } catch {}
}
async function api(path, options = {}) {
  const token = getSessionToken();
  const res = await fetch(path, {
    credentials: "same-origin",
    signal: options.signal || AbortSignal.timeout(8000),
    ...options,
    headers: { "Content-Type": "application/json",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(options.headers || {}) },
    body: options.body ? JSON.stringify(options.body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (data && data.sessionToken) storeSessionToken(data.sessionToken);
  if (!res.ok) {
    const err = new Error(data.error || `Request failed (${res.status})`);
    err.status = res.status;
    throw err;
  }
  return data;
}
// Plans: free < pro < business < enterprise. Legacy "premium" counts as business.
const PLAN_RANK = { free: 0, pro: 1, business: 2, enterprise: 3 };
const normPlan = (plan) => plan === "premium" ? "business"
  : (PLAN_RANK[plan] !== undefined ? plan : "free");
const myPlan = () => normPlan(me && me.plan);
const planRank = (plan) => PLAN_RANK[normPlan(plan)];
const hasPro = () => !!me && planRank(me.plan) >= 1;
const hasBusiness = () => !!me && planRank(me.plan) >= 2;
const PLAN_LABEL = { free: "Free", pro: "⭐ Pro", business: "🚀 Business", enterprise: "🏢 Enterprise" };
const planBadge = (plan) => `<span class="badge ${normPlan(plan)}">${PLAN_LABEL[normPlan(plan)]}</span>`;
const tierBadge = (tier) => `<span class="badge ${tier}">${tier === "pro" ? "⭐ Pro" : tier === "business" ? "🚀 Business" : "🏢 Enterprise"}</span>`;
const lockNote = (tier, what) => `<div class="upsell">🔒 <strong>${what}</strong> ${tier === "pro" ? "is a Pro feature" : "is a Business feature"}.
  <a href="/pricing"><strong>Upgrade to ${tier === "pro" ? "Pro" : "Business"} →</strong></a></div>`;

const LOGGED_IN_HINT = "sniplink-logged-in";
function setLoggedInHint(on) {
  try {
    if (on) localStorage.setItem(LOGGED_IN_HINT, "1");
    else localStorage.removeItem(LOGGED_IN_HINT);
  } catch {}
}
function hasLoggedInHint() {
  try { return localStorage.getItem(LOGGED_IN_HINT) === "1"; }
  catch { return false; }
}
async function fetchMe() {
  try { return (await api("/api/me")).user; } catch { return null; }
}
async function loadMe() {
  // Instant paint from cached profile; refreshed below.
  try { const c = JSON.parse(localStorage.getItem("sniplink-me") || "null");
    if (c && getSessionToken()) { me = c; renderNav(); } } catch {}
  me = await fetchMe();
  // A lagging read replica can briefly report logged-out right after
  // sign-in/reload. If we were logged in before, retry before flipping
  // the nav to logged-out (prevents the flicker).
  if (!me && (hasLoggedInHint() || getSessionToken())) {
    for (const delay of [400, 900]) {
      await new Promise((r) => setTimeout(r, delay));
      me = await fetchMe();
      if (me) break;
    }
  }
  if (!me) { clearSessionToken(); try { localStorage.removeItem("sniplink-me"); } catch {} }
  else { try { localStorage.setItem("sniplink-me", JSON.stringify(me)); } catch {} }
  setLoggedInHint(!!me);
  renderNav();
}

// ---------- mobile sidebar drawer ----------
// On <=860px the header is logo + hamburger; #nav-links becomes a
// slide-in drawer (see styles.css). Desktop layout is untouched.
function setNavOpen(open) {
  document.body.classList.toggle("nav-open", !!open);
  const toggle = document.querySelector(".nav-toggle");
  if (toggle) {
    toggle.setAttribute("aria-expanded", open ? "true" : "false");
    toggle.setAttribute("aria-label", open ? "Close menu" : "Open menu");
  }
}
function closeNav() { setNavOpen(false); }
function initMobileNav() {
  const toggle = document.querySelector(".nav-toggle");
  const nav = document.getElementById("nav-links");
  if (!toggle || !nav || toggle.dataset.navInit) return;
  toggle.dataset.navInit = "1";
  toggle.addEventListener("click", () =>
    setNavOpen(!document.body.classList.contains("nav-open")));
  const close = document.querySelector(".nav-close");
  if (close) close.addEventListener("click", closeNav);
  const overlay = document.querySelector(".nav-overlay");
  if (overlay) overlay.addEventListener("click", closeNav);
  // Any link inside the drawer (incl. Log out) closes it; the SPA
  // click interceptor still handles routing.
  nav.addEventListener("click", (e) => {
    if (e.target.closest && e.target.closest("a")) closeNav();
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && document.body.classList.contains("nav-open")) {
      closeNav();
      toggle.focus();
    }
  });
  window.addEventListener("resize", () => {
    if (window.innerWidth > 860) closeNav();
  });
}
initMobileNav();

function renderNav() {
  const el = document.getElementById("nav-auth");
  const drawerUser = document.getElementById("drawer-user");
  if (drawerUser) drawerUser.innerHTML = me
    ? `<strong>${esc(me.name)}</strong>${esc(me.email || "")}` : "";
  if (me) setLoggedInHint(true);
  if (me) {
    el.innerHTML = `
      <a href="/dashboard">My Links</a>
      <a href="/create">Create Link</a>
      <a href="/tools">Tools</a>
      <a href="/settings">Settings</a>
      ${me.role === "admin" ? '<a href="/admin">Admin</a>' : ""}
      ${planBadge(me.plan)}
      <a href="#" id="nav-logout">Log out (${esc(me.name.split(" ")[0])})</a>`;
    document.getElementById("nav-logout").addEventListener("click", async (e) => {
      e.preventDefault();
      await doLogout();
    });
  } else {
    el.innerHTML = `<a href="/login">Log in</a>
      <a class="button-like primary" href="/signup">Sign up free</a>`;
  }
}



// Log out everywhere this browser knows about: server session, bearer
// token, cached profile and logged-in hint, then go home.
async function doLogout() {
  await api("/api/auth/logout", { method: "POST" }).catch(() => {});
  me = null; clearSessionToken(); setLoggedInHint(false);
  try { localStorage.removeItem("sniplink-me"); } catch {}
  renderNav(); navigate("/");
  showToast("You have been logged out.");
}

// ---------- tap-to-copy ----------
let toastTimer=null;
function showToast(msg){
  let el=document.getElementById("toast");
  if(!el){el=document.createElement("div");el.id="toast";el.className="toast";el.setAttribute("role","status");el.setAttribute("aria-live","polite");document.body.appendChild(el);}
  el.textContent=msg;el.classList.add("show");
  clearTimeout(toastTimer);toastTimer=setTimeout(()=>el.classList.remove("show"),2200);
}
async function copyText(text,el){
  let ok=false;
  try{await navigator.clipboard.writeText(text);ok=true;}catch{
    try{const ta=document.createElement("textarea");ta.value=text;ta.style.position="fixed";ta.style.opacity="0";
      document.body.appendChild(ta);ta.focus();ta.select();
      ok=document.execCommand("copy");ta.remove();}catch{}
  }
  if(el){el.classList.remove("copied-flash");void el.offsetWidth;el.classList.add("copied-flash");
    const hint=el.querySelector(".copy-hint");
    if(hint){const old=hint.dataset.label||hint.textContent;hint.dataset.label=old;
      hint.textContent=ok?"✓ Copied!":"Copy failed";
      setTimeout(()=>{hint.textContent=old;},1800);}}
  showToast(ok?"✓ Copied to clipboard":"Couldn't copy — long-press to copy manually");
  if(navigator.vibrate)try{navigator.vibrate(15);}catch{}
  return ok;
}
// Short URL that copies on tap; separate ↗ opens it.
function shortLinkHtml(url,label){
  const shown=label||url.replace(/^https?:\/\//,"");
  return `<span class="tap-copy-wrap"><button type="button" class="tap-copy" data-copy-url="${esc(url)}"
    title="Tap to copy" aria-label="Copy ${esc(url)}"><span class="tap-copy-text">${esc(shown)}</span><span class="copy-hint" aria-hidden="true">📋 Tap to copy</span></button><a class="open-link" href="${esc(url)}" target="_blank" rel="noopener" title="Open link" aria-label="Open ${esc(url)} in a new tab">↗</a></span>`;
}
document.addEventListener("click",(e)=>{
  const b=e.target.closest&&e.target.closest("[data-copy-url],[data-copy]");
  if(!b)return;
  const text=b.dataset.copyUrl||b.dataset.copy;
  if(!text)return;
  copyText(text,b.classList.contains("tap-copy")?b:null).then((ok)=>{
    if(ok&&!b.classList.contains("tap-copy")&&b.tagName==="BUTTON"){
      const old=b.dataset.label||b.textContent;b.dataset.label=old;b.textContent="Copied ✓";
      setTimeout(()=>{b.textContent=old;},1800);}
  });
});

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
      <span style="min-width:0">${shortLinkHtml(r.shortUrl)}
      <span class="hint" style="display:block;word-break:break-all">${esc(r.url)}</span></span>
    </div>`).join("") : "";
}

function viewHome() {
  app.innerHTML = `
  <section class="hero">
    <h1>Create short, memorable links<br>in seconds</h1>
    <p>Shorten free — no account needed. Free accounts get 25 links a month, basic
       click counts and standard QR codes. Pro adds custom aliases, advanced analytics,
       UTM tools and CSV exports. Business adds custom domains, team accounts, geo &amp;
       device targeting, bulk shortening, API access and link scheduling.</p>
  </section>

  <section class="card" aria-label="URL shortener">
    <form id="guest-form">
      <label for="guest-url">Enter a long URL to shorten</label>
      <input id="guest-url" type="url" inputmode="url" required
        placeholder="https://example.com/your/very/long/page?with=tracking">
      <label for="guest-alias">Custom alias <span class="optional">(optional${hasPro() ? "" : " · ⭐ Pro"})</span></label>
      <div class="alias-row">
        <span class="alias-prefix">sniplink.xyz/</span>
        <input id="guest-alias" type="text" pattern="[A-Za-z0-9][A-Za-z0-9_-]{1,39}"
          placeholder="my-link" autocomplete="off">
      </div>
      <p style="margin-top:16px"><button class="primary big" type="submit" style="width:100%">Shorten URL</button></p>
      <p class="hint">${me
        ? "This link will be saved to your account."
        : 'No account needed. <a href="/signup">Create a free account</a> to keep your links and see click counts — upgrade to Pro or Business when you need more.'}</p>
      <div id="guest-result"></div>
    </form>
    <div id="recent-links" style="margin-top:14px"></div>
  </section>

  <section class="stats-grid" aria-label="Why SnipLink">
    <div class="stat"><div class="num">25</div><div class="lbl">free links / month</div></div>
    <div class="stat"><div class="num">🌍</div><div class="lbl">geo redirects by city</div></div>
    <div class="stat"><div class="num">$7</div><div class="lbl">Pro / month</div></div>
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
      ["✏️", "Custom aliases ⭐ Pro", "sniplink.xyz/promo instead of random characters. Memorable, trustworthy, clickable — with 500 links a month on Pro."],
      ["📊", "Advanced analytics ⭐ Pro", "Country, city, referrer, UTM campaign, device and browser for every click — know which ad actually worked."],
      ["📱", "QR codes — free & customised", "Every plan gets a standard QR code for flyers, packaging and events. Pro adds custom colours and sizes."],
      ["🔒", "Password & expiry ⭐ Pro", "Lock sensitive links behind a password, set expiry dates and click limits for campaigns."],
      ["🎯", "UTM builder & CSV exports ⭐ Pro", "Build campaign-tagged URLs in seconds and export your links and clicks to CSV."],
      ["🔀", "A/B rotation & link-in-bio ⭐ Pro", "Split-test two destinations and publish all your important links on one bio page."],
      ["🌍", "Geo & device targeting 🚀 Business", "One link, different destination per country, region, city or device. Nigeria sees one page, Ghana sees another."],
      ["⚡", "Bulk, API, domains & teams 🚀 Business", "Unlimited links, shorten in bulk, automate with API keys, use your own domain, invite your team and schedule links."],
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
    <div class="table-wrap compare-wrap" tabindex="0" aria-label="Comparison table, scroll sideways for more"><table>
      <tr><th>Feature</th><th>SnipLink</th><th>TinyURL</th><th>Bitly</th></tr>
      <tr><td>Free links</td><td>25 / month</td><td>Basic</td><td>Limited</td></tr>
      <tr><td>Geo &amp; device targeting</td><td>✅ Business, city-level</td><td>❌</td><td>Paid tiers</td></tr>
      <tr><td>Advanced analytics</td><td>✅ Pro</td><td>Limited</td><td>Paid tiers</td></tr>
      <tr><td>QR codes</td><td>✅ Free standard, Pro custom</td><td>❌</td><td>Paid tiers</td></tr>
      <tr><td>Team accounts &amp; API</td><td>✅ Business</td><td>❌</td><td>Paid tiers</td></tr>
      <tr><td>Pricing</td><td>✅ Pro from $7/mo</td><td>❌</td><td>❌</td></tr>
    </table></div>
    <p class="hint" style="text-align:center">Read the full comparison on our
      <a href="https://blog.sniplink.xyz/sniplink-vs-tinyurl-bitly">blog</a>.</p>
  </section>

  <section class="card">
    <h2 style="text-align:center">Frequently asked questions</h2>
    ${[
      ["Is SnipLink free?", "Yes. The free plan shortens 25 links a month with basic click counts and standard QR codes, and links never expire. Pro ($7/month) adds 500 links a month, custom aliases, advanced analytics, QR customisation, a UTM builder, CSV exports, password/expiry controls, A/B rotation and a link-in-bio page. Business ($19/month) adds unlimited links, custom domains, bulk shortening, team accounts, geo & device targeting, API access and link scheduling."],
      ["Do short links expire?", "No — links never expire unless you set an expiry date or click limit yourself (Pro and above). Business can also schedule links to activate and deactivate automatically."],
      ["Can I track who clicks?", "Free accounts see basic click counts. Pro and above show country, region, city, referrer, UTM tags, device, browser, unique visitors and daily trends, with CSV exports. Raw IP addresses are never stored."],
      ["What is a geo redirect?", "One short link that sends visitors to different pages by location — city, region, country or continent — with a default for everyone else. Geo and device targeting are Business features."],
      ["How do I pay?", "By card in USD via Stripe: Pro is $7/month or $70/year, Business is $19/month or $190/year. Enterprise is custom — email support@sniplink.xyz."],
      ["What happened to my old plan?", "Existing Premium subscribers now have Business, with every Business feature included."],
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
    if (alias && !hasPro()) {
      out.innerHTML = `<div class="upsell">⭐ Custom aliases are a Pro feature.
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
        <div>Your short link — tap it to copy:</div>
        ${shortLinkHtml(link.shortUrl)}
        <div class="actions" style="margin-top:10px">
          <button type="button" id="copy-btn">Copy</button>
          <button type="button" id="share-btn">Share</button>
          ${me ? '<a class="button-like" href="/dashboard">Manage in dashboard</a>'
               : '<a class="button-like" href="/signup">Save links with a free account</a>'}
        </div></div>`;
      saveRecent(link, url);
      document.getElementById("copy-btn").addEventListener("click", () =>
        copyText(link.shortUrl));
      document.getElementById("share-btn").addEventListener("click", async () => {
        if (navigator.share) { try { await navigator.share({ url: link.shortUrl }); } catch {} }
        else { copyText(link.shortUrl); }
      });
    } catch (err) {
      if (err.status === 404 || err instanceof TypeError) {
        const payload = btoa(unescape(encodeURIComponent(
          JSON.stringify({ u: url.startsWith("http") ? url : "https://" + url }))))
          .replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
        const instant = `${location.origin}${location.pathname}?r=${payload}`;
        out.innerHTML = `<div class="result"><div>Your short link — tap it to copy:</div>
          ${shortLinkHtml(instant)}
          <p class="hint">Accounts, analytics and Pro/Business features need the backend deployed — see the README.</p></div>`;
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
const FALLBACK_PLANS = {
  free: { linkLimitPerMonth: 25 },
  pro: { linkLimitPerMonth: 500, prices: { monthly: { usd: 7 }, yearly: { usd: 70 } } },
  business: { prices: { monthly: { usd: 19 }, yearly: { usd: 190 } } },
  enterprise: {},
  providers: {},
};
async function viewPricing() {
  if (!plans || !plans.pro) {
    try { plans = await api("/api/plans"); } catch { plans = FALLBACK_PLANS; }
  }
  const price = (tier, period) =>
    plans?.[tier]?.prices?.[period]?.usd ?? FALLBACK_PLANS[tier].prices[period].usd;
  const current = me ? myPlan() : null;
  const stripeOff = plans?.providers?.stripe === false;
  let period = "monthly";

  const card = (tier, title, blurb, features, cta, cls = "") => `
    <div class="plan ${cls} ${current === tier ? "current" : ""}">
      ${current === tier ? '<span class="badge current-badge">Your current plan</span>' : ""}
      <h2>${title}</h2>
      <p class="hint">${blurb}</p>
      ${tier === "free"
        ? '<div class="price">$0</div><p class="hint">Forever free</p>'
        : tier === "enterprise"
        ? '<div class="price">Custom</div><p class="hint">Tailored to your team</p>'
        : `<div class="price">$<span data-price="${tier}">${price(tier, period)}</span><span class="hint" data-per="${tier}">/month</span></div>
           <p class="hint" data-alt="${tier}">or $${price(tier, "yearly")}/year — two months free</p>`}
      <ul>${features.map((f) => f.startsWith("—")
        ? `<li class="no">${f.slice(1).trim()}</li>` : `<li>${f}</li>`).join("")}</ul>
      <div class="plan-cta">${cta}</div>
    </div>`;

  const paidCta = (tier, label) => {
    if (current && planRank(current) >= planRank(tier))
      return `<button disabled style="width:100%">${current === tier ? "Your current plan" : "Included in your plan"}</button>`;
    if (!me) return `<a class="button-like gold" style="width:100%" href="/login">Log in to upgrade to ${label}</a>`;
    if (stripeOff) return `<button disabled style="width:100%">Card checkout coming soon</button>`;
    return `<button class="gold checkout-btn" style="width:100%" data-checkout="${tier}">Upgrade to ${label}</button>
      <div data-checkout-error="${tier}"></div>`;
  };

  app.innerHTML = `
  <h1 class="page" style="text-align:center">Simple pricing</h1>
  <p class="hint" style="text-align:center">Start free. Upgrade when you grow.
     All prices in USD, paid securely by card via Stripe.</p>
  <div class="billing-toggle" role="group" aria-label="Billing period">
    <button type="button" data-period="monthly" class="active">Monthly</button>
    <button type="button" data-period="yearly">Yearly <span class="badge pro">2 months free</span></button>
  </div>
  <section class="pricing pricing-4">
    ${card("free", "Free", "For getting started", [
      "Basic link shortening",
      `${plans?.free?.linkLimitPerMonth ?? 25} links / month`,
      "Basic click counts",
      "Standard QR codes",
      "Links never expire",
      "— Custom aliases & advanced analytics",
      "— Custom domains, teams & API",
    ], current === "free"
      ? '<button disabled style="width:100%">Your current plan</button>'
      : current
        ? '<button disabled style="width:100%">Included in your plan</button>'
        : '<a class="button-like" style="width:100%" href="/signup">Create free account</a>')}
    ${card("pro", "⭐ Pro", "For creators & marketers", [
      `${plans?.pro?.linkLimitPerMonth ?? 500} links / month`,
      "Custom aliases",
      "Advanced analytics",
      "QR code customisation",
      "UTM builder",
      "CSV exports",
      "Password & expiry controls",
      "A/B link rotation",
      "Link-in-bio page",
    ], paidCta("pro", "Pro"), "featured")}
    ${card("business", "🚀 Business", "For teams & brands", [
      "Unlimited links",
      "Everything in Pro",
      "Custom domains",
      "Bulk shortening",
      "Team accounts",
      "Geo & device targeting",
      "API access",
      "Link scheduling",
    ], paidCta("business", "Business"))}
    ${card("enterprise", "🏢 Enterprise", "For larger organisations", [
      "Everything in Business",
      "Higher limits",
      "Dedicated support",
      "Advanced security",
      "Custom integrations",
      "Team permissions",
    ], current === "enterprise"
      ? '<button disabled style="width:100%">Your current plan</button>'
      : `<a class="button-like" style="width:100%" href="mailto:support@sniplink.xyz?subject=${encodeURIComponent("SnipLink Enterprise enquiry")}">Contact us</a>`)}
  </section>
  <p class="hint" style="text-align:center">Existing Premium subscribers now have Business.
     Questions? Email <a href="mailto:support@sniplink.xyz">support@sniplink.xyz</a>.</p>`;

  app.querySelectorAll("[data-period]").forEach((b) => b.addEventListener("click", () => {
    period = b.dataset.period;
    app.querySelectorAll("[data-period]").forEach((x) =>
      x.classList.toggle("active", x === b));
    for (const tier of ["pro", "business"]) {
      const el = app.querySelector(`[data-price="${tier}"]`);
      if (el) el.textContent = price(tier, period);
      const per = app.querySelector(`[data-per="${tier}"]`);
      if (per) per.textContent = period === "monthly" ? "/month" : "/year";
      const alt = app.querySelector(`[data-alt="${tier}"]`);
      if (alt) alt.textContent = period === "monthly"
        ? `or $${price(tier, "yearly")}/year — two months free`
        : `equivalent to $${(price(tier, "yearly") / 12).toFixed(2)}/month`;
    }
  }));

  app.querySelectorAll("[data-checkout]").forEach((btn) =>
    btn.addEventListener("click", async () => {
      const tier = btn.dataset.checkout;
      const label = btn.textContent;
      btn.disabled = true; btn.textContent = "Redirecting to checkout…";
      try {
        const data = await api("/api/checkout", { method: "POST",
          body: { plan: tier, period, provider: "stripe" } });
        location.href = data.checkoutUrl || data.url;
      } catch (err) {
        const box = app.querySelector(`[data-checkout-error="${tier}"]`);
        if (box) box.innerHTML = errorBox(err.message);
        btn.disabled = false; btn.textContent = label;
      }
    }));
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
      const data = await api("/api/auth/register/verify", { method: "POST", body: {
        email: pendingEmail, code: document.getElementById("code").value.trim() } });
      storeSessionToken(data.sessionToken);
      me = data.user; renderNav(); navigate("/dashboard");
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
function viewLogin(params) {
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
    <form id="twofa-form" hidden>
      <p class="result">🛡️ Two-factor authentication is on for this account.
        Enter the 6-digit code from your authenticator app — or one of your
        backup codes (XXXX-XXXX).</p>
      <label for="twofa-code">Authentication code</label>
      <input id="twofa-code" inputmode="text" autocomplete="one-time-code"
        required placeholder="123456"
        style="font-size:1.4rem;letter-spacing:6px;text-align:center;font-weight:800">
      <div id="twofa-error"></div>
      <button class="primary" id="twofa-btn" style="width:100%;margin-top:20px;padding:14px">Verify &amp; log in</button>
      <p class="hint" style="text-align:center;margin-top:14px">
        <a href="/login" id="twofa-back">Back to log in</a></p>
    </form>
    <p class="hint" style="text-align:center;margin-top:16px">
      <a href="/forgot">Forgot your password?</a> ·
      New here? <a href="/signup">Sign up free</a></p>
  </section>`;
  googleButton().then((h) => { const el = document.getElementById("google-slot"); if (el) el.innerHTML = h; });
  let challenge = params && params.get("challenge") ? params.get("challenge") : "";
  const showTwoFactor = (token) => {
    challenge = token;
    document.getElementById("login-form").hidden = true;
    document.getElementById("google-slot").hidden = true;
    document.getElementById("twofa-form").hidden = false;
    document.getElementById("twofa-code").focus();
  };
  if (challenge) { showTwoFactor(challenge);
    history.replaceState(null, "", "/login"); }
  document.getElementById("login-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    try {
      const data = await api("/api/auth/login", { method: "POST", body: {
        email: document.getElementById("email").value,
        password: document.getElementById("password").value } });
      if (data.requires2fa) { showTwoFactor(data.challenge); return; }
      storeSessionToken(data.sessionToken);
      me = data.user; renderNav();
      navigate(me.role === "admin" ? "/admin" : "/dashboard");
    } catch (err) {
      document.getElementById("form-error").innerHTML = errorBox(err.message);
    }
  });
  document.getElementById("twofa-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const btn = document.getElementById("twofa-btn");
    btn.disabled = true; btn.textContent = "Verifying…";
    try {
      const data = await api("/api/auth/login/2fa", { method: "POST", body: {
        challenge, code: document.getElementById("twofa-code").value.trim() } });
      storeSessionToken(data.sessionToken);
      me = data.user; renderNav();
      navigate(data.user.role === "admin" ? "/admin" : "/dashboard");
    } catch (err) {
      document.getElementById("twofa-error").innerHTML = errorBox(err.message);
      btn.disabled = false; btn.textContent = "Verify & log in";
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
    if (data.user) { me = data.user; renderNav(); }
    const tier = normPlan(data.plan || data.user?.plan || me?.plan);
    const label = PLAN_LABEL[tier].replace(/^\S+\s/, "");
    const unlocked = tier === "business" || tier === "enterprise"
      ? "Unlimited links, custom domains, bulk shortening, team accounts, geo & device targeting, API access and link scheduling — plus everything in Pro."
      : "500 links a month, custom aliases, advanced analytics, QR customisation, the UTM builder, CSV exports, password & expiry controls, A/B rotation and your link-in-bio page.";
    app.innerHTML = `<section class="card narrow" style="text-align:center">
      <h1 class="page">${data.paid ? `🎉 You're on ${label}!` : "Payment not confirmed yet"}</h1>
      <p class="hint">${data.paid ? unlocked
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
  const dots = data.map((d, i) => `<circle cx="${x(i)}" cy="${y(d.clicks)}" r="11" fill="transparent" class="chart-hit"
      data-tip="${esc(new Date(d.t).toLocaleString([], { hour: "2-digit", minute: "2-digit", day: "numeric", month: "short" }))} — ${d.clicks} visit${d.clicks === 1 ? "" : "s"}">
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
      stroke-width="34" stroke-dasharray="${Math.max(0, frac * C - 2)} ${C}" class="donut-seg"
      data-filter-group="referrer" data-filter-value="${esc(r.value)}" tabindex="0" role="button"
      aria-label="Filter by referrer ${esc(r.value)}"
      data-tip="${esc(r.value)} — ${r.clicks} clicks (${pct(r.clicks, total)}%) · tap to filter"
      stroke-dashoffset="${-offset * C}" transform="rotate(-90 110 110)">
      <title>${esc(r.value)} — ${r.clicks} (${pct(r.clicks, total)}%)</title></circle>`;
    offset += frac;
    return seg;
  }).join("");
  const legend = top.map((r, i) => `<div class="legend-row" data-filter-group="referrer" data-filter-value="${esc(r.value)}" tabindex="0" role="button" title="Tap to filter recent clicks" data-tip="${esc(r.value)} — ${r.clicks} clicks (${pct(r.clicks, total)}%) · tap to filter">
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

function hBars(rows, total, format, group) {
  const top = (rows || []).slice(0, 7);
  if (!top.length) return `<p class="hint">No data yet.</p>`;
  const max = Math.max(...top.map((r) => r.clicks));
  return top.map((r, i) => `<div class="hbar-row${group ? " hbar-clickable" : ""}" ${group ? `data-filter-group="${group}" data-filter-value="${esc(r.value)}" tabindex="0" role="button" title="Tap to filter recent clicks"` : ""}
      data-tip="${esc(format ? format(r.value) : r.value)} — ${r.clicks} clicks (${pct(r.clicks, total)}%)${group ? " · tap to filter" : ""}">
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
  const max = Math.max(1, ...(byCountry || [])
    .filter((r) => COUNTRY_CENTROIDS[r.value]).map((r) => r.clicks));
  const bubbles = (byCountry || []).filter((r) => COUNTRY_CENTROIDS[r.value]).map((r) => {
    const [lat, lon] = COUNTRY_CENTROIDS[r.value];
    const radius = 5 + 13 * Math.sqrt(r.clicks / max);
    return `<circle cx="${px(lon)}" cy="${py(lat)}" r="${radius.toFixed(1)}" class="map-bubble" data-filter-group="country" data-filter-value="${esc(r.value)}" tabindex="0" role="button"
        data-tip="${esc(countryLabel(r.value))} — ${r.clicks} clicks (${pct(r.clicks, total)}%) · tap to filter">
        <title>${esc(countryLabel(r.value))} — ${r.clicks} (${pct(r.clicks, total)}%)</title></circle>
      <circle cx="${px(lon)}" cy="${py(lat)}" r="2.4" class="map-dot"/>`;
  }).join("");
  return `<svg viewBox="0 0 ${W} ${H}" class="chart-svg map-svg" role="img" aria-label="Visits by country map">${land}${bubbles}</svg>`;
}

// ----- interactive stats state -----
let advSeq = 0;
const advStates = new Map();
function dailyBarsChart(rows) {
  // rows: [{label, clicks}]
  if (!rows.length) return `<p class="hint">No clicks in this range yet.</p>`;
  const W = 720, H = 240, padL = 38, padR = 12, padT = 16, padB = 34;
  const max = Math.max(4, ...rows.map((r) => r.clicks));
  const niceMax = Math.ceil(max / 4) * 4;
  const bw = (W - padL - padR) / rows.length;
  const y = (v) => padT + (1 - v / niceMax) * (H - padT - padB);
  const grid = [0, .25, .5, .75, 1].map((f) => {
    const v = Math.round(niceMax * f);
    return `<line x1="${padL}" y1="${y(v)}" x2="${W - padR}" y2="${y(v)}" class="chart-grid"/>
      <text x="${padL - 8}" y="${y(v) + 4}" class="chart-axis" text-anchor="end">${v}</text>`;
  }).join("");
  const step = rows.length > 20 ? 5 : rows.length > 10 ? 2 : 1;
  const bars = rows.map((r, i) => {
    const h = Math.max(r.clicks ? 3 : 0, (H - padT - padB) * r.clicks / niceMax);
    return `<rect x="${(padL + i * bw + bw * 0.15).toFixed(1)}" y="${(y(0) - h).toFixed(1)}"
      width="${(bw * 0.7).toFixed(1)}" height="${h.toFixed(1)}" rx="3" class="day-bar"
      data-tip="${esc(r.label)} — ${r.clicks} click${r.clicks === 1 ? "" : "s"}"><title>${esc(r.label)} — ${r.clicks}</title></rect>
      ${i % step === 0 ? `<text x="${(padL + i * bw + bw / 2).toFixed(1)}" y="${H - 10}" class="chart-axis" text-anchor="middle">${esc(r.short)}</text>` : ""}`;
  }).join("");
  return `<svg viewBox="0 0 ${W} ${H}" class="chart-svg" role="img" aria-label="Clicks per day">${grid}${bars}</svg>`;
}
function rangeRows(s, range) {
  const days = (s.clicksByDay || []);
  const fmt = (d) => new Date(d + "T00:00:00").toLocaleDateString([],
    { day: "numeric", month: "short", year: "numeric" });
  const mk = (arr) => arr.map((d) => ({ label: fmt(d.day), short: d.day.slice(5), clicks: d.clicks }));
  if (range === "7d") return mk(days.slice(-7));
  if (range === "30d") return mk(days.slice(-30));
  return mk(days);
}
function rangeClicks(s, range) {
  if (range === "24h") return s.clicksLast24h ?? (s.hourly || []).reduce((a, h) => a + h.clicks, 0);
  if (range === "7d") return s.clicksLast7d ?? rangeRows(s, "7d").reduce((a, r) => a + r.clicks, 0);
  if (range === "30d") return rangeRows(s, "30d").reduce((a, r) => a + r.clicks, 0);
  return s.clicks || 0;
}
function animateCounters(root) {
  root.querySelectorAll("[data-count]").forEach((el) => {
    const target = Number(el.dataset.count) || 0;
    if (!target || matchMedia("(prefers-reduced-motion: reduce)").matches) {
      el.textContent = target; return;
    }
    const t0 = performance.now(), dur = 700;
    const tick = (now) => {
      const p = Math.min(1, (now - t0) / dur);
      el.textContent = Math.round(target * (1 - Math.pow(1 - p, 3)));
      if (p < 1) requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  });
}
function statsSummaryText(s, range) {
  const top = (rows, fmt) => (rows || []).slice(0, 3)
    .map((r) => `${fmt ? fmt(r.value) : r.value} (${r.clicks})`).join(", ") || "—";
  return [
    `📊 SnipLink stats${s.alias ? " for /" + s.alias : ""}`,
    `Total clicks: ${s.clicks || 0} · Last 24h: ${s.clicksLast24hIsMinimum ? "≥" : ""}${s.clicksLast24h ?? 0} · Last 7 days: ${s.clicksLast7dIsMinimum ? "≥" : ""}${s.clicksLast7d ?? 0}`,
    `Unique visitors: ${s.uniqueVisitorsIsMinimum ? "≥" : ""}${s.uniqueVisitors ?? 0}`,
    s.earlierClicks ? `Includes ${s.earlierClicks} earlier clicks from before detailed tracking.` : "",
    `Top countries: ${top(s.byCountry, countryLabel)}`,
    `Top referrers: ${top(s.byReferrer)}`,
    `Devices: ${top(s.byDevice)}`,
    s.url ? `Destination: ${s.url}` : "",
  ].filter(Boolean).join("\n");
}
function renderAdvancedStats(s, opts = {}) {
  const id = "adv-" + (++advSeq);
  advStates.set(id, { s, range: "24h", chart: "area", filters: {}, onRefresh: opts.onRefresh || null });
  queueMicrotask(() => hydrateAdvancedStats(id));
  return `<div class="adv-stats" id="${id}"></div>`;
}
function hydrateAdvancedStats(id) {
  const root = document.getElementById(id);
  const st = advStates.get(id);
  if (!root || !st) return;
  const s = st.s, range = st.range;
  const total = s.clicks || 0;
  const tracked = (s.byCountry || []).reduce((a, r) => a + r.clicks, 0) || total;
  const updated = new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  const inRange = rangeClicks(s, range);
  const inRangeIsMinimum = (range === "24h" && s.clicksLast24hIsMinimum) ||
    (range === "7d" && s.clicksLast7dIsMinimum);
  const earlierNote = s.earlierClicks
    ? ` · includes ${s.earlierClicks} earlier clicks from before detailed tracking, shown as “Earlier clicks…” in the breakdowns below${s.uniqueVisitorsIsMinimum ? "; unique visitors is a minimum" : ""}`
    : "";
  const rangeLabel = { "24h": "last 24 hours", "7d": "last 7 days", "30d": "last 30 days", all: "all time" }[range];
  const mainChart = range === "24h" && st.chart === "area"
    ? areaChart(s.hourly)
    : dailyBarsChart(range === "24h"
        ? (s.hourly || []).map((h) => ({ label: new Date(h.t).toLocaleString([],
            { hour: "2-digit", minute: "2-digit", day: "numeric", month: "short" }),
            short: new Date(h.t).getHours() + ":00", clicks: h.clicks }))
        : rangeRows(s, range));
  const activeFilters = Object.entries(st.filters).filter(([, v]) => v);
  let recent = (s.recentClicks || []);
  for (const [group, value] of activeFilters) {
    recent = recent.filter((c) =>
      group === "referrer" ? (c.referrerHost || "Direct") === value
      : group === "device" ? c.device === value
      : group === "country" ? c.country === value
      : group === "browser" ? c.browser === value
      : group === "os" ? c.os === value : true);
  }
  const rangeBtn = (r, label) =>
    `<button type="button" class="range-btn${range === r ? " active" : ""}" data-range="${r}" aria-pressed="${range === r}">${label}</button>`;
  root.innerHTML = `
    <div class="adv-head">
      <div><div class="adv-title">${inRangeIsMinimum ? "≥" : ""}<strong data-count="${inRange}">0</strong> tracked visits in the ${rangeLabel}.</div>
      <div class="hint">Last update at ${updated} · ${total} total clicks · ${s.clicksLast7dIsMinimum ? "≥" : ""}${s.clicksLast7d ?? 0} in the last 7 days · breakdowns below are all-time${earlierNote} — tap a referrer, device or country to filter recent clicks</div></div>
      <span class="badge pro">Live analytics</span>
    </div>
    <div class="adv-toolbar" role="group" aria-label="Statistics controls">
      <div class="range-group">${rangeBtn("24h", "24h")}${rangeBtn("7d", "7 days")}${rangeBtn("30d", "30 days")}${rangeBtn("all", "All")}</div>
      <div class="range-group" role="group" aria-label="Chart type">
        <button type="button" class="range-btn${st.chart === "area" ? " active" : ""}" data-chart="area" aria-pressed="${st.chart === "area"}">📈 Area</button>
        <button type="button" class="range-btn${st.chart === "bars" ? " active" : ""}" data-chart="bars" aria-pressed="${st.chart === "bars"}">📊 Bars</button>
      </div>
      <span class="actions">
        ${st.onRefresh ? `<button type="button" class="small" data-adv-refresh>↻ Refresh</button>` : ""}
        <button type="button" class="small" data-adv-copy>📋 Copy summary</button>
      </span>
    </div>
    ${activeFilters.length ? `<div class="adv-filters">Filtering recent clicks:
      ${activeFilters.map(([g, v]) => `<button type="button" class="filter-chip" data-clear-filter="${g}" title="Clear filter">${esc(g)}: ${esc(g === "country" ? countryLabel(v) : v)} ✕</button>`).join("")}
      <button type="button" class="small" data-clear-all>Clear all</button></div>` : ""}
    <div class="stats-grid adv-kpis">
      <div class="stat"><div class="num" data-count="${total}">0</div><div class="lbl">Total clicks</div></div>
      <div class="stat"><div class="num">${s.uniqueVisitorsIsMinimum ? "≥" : ""}<span data-count="${s.uniqueVisitors ?? 0}">0</span></div><div class="lbl">Unique visitors</div></div>
      <div class="stat"><div class="num" data-count="${(s.byCountry || []).filter((r) => r.value !== "Unknown" && !r.value.startsWith("Earlier clicks")).length}">0</div><div class="lbl">Countries</div></div>
      <div class="stat"><div class="num" data-count="${(s.byReferrer || []).filter((r) => !r.value.startsWith("Earlier clicks")).length}">0</div><div class="lbl">Referrers</div></div>
      <div class="stat"><div class="num">${s.lastClickAt ? new Date(s.lastClickAt).toLocaleDateString() : "—"}</div><div class="lbl">Last click</div></div>
    </div>
    <section class="adv-panel"><h3>Clicks · ${rangeLabel}</h3>${mainChart}</section>
    <div class="adv-two">
      <section class="adv-panel"><h3>Referrers.</h3>${donutChart(s.byReferrer, tracked)}</section>
      <section class="adv-panel"><h3>Browsers.</h3>${hBars(s.byBrowser, tracked, null, "browser")}</section>
    </div>
    <div class="adv-two">
      <section class="adv-panel"><h3>Countries.</h3>${worldMap(s.byCountry, tracked)}
        <div class="map-top">${hBars(s.byCountry, tracked, countryLabel, "country")}</div></section>
      <section class="adv-panel"><h3>Operating systems.</h3>${hBars(s.byOs, tracked, null, "os")}
        <h3 class="adv-sub">Devices.</h3>${hBars(s.byDevice, tracked, null, "device")}</section>
    </div>
    <div class="adv-two">
      <section class="adv-panel"><h3>Cities.</h3>${hBars(s.byCity, tracked)}</section>
      <section class="adv-panel"><h3>Campaigns &amp; sources.</h3>
        ${hBars(s.byUtmCampaign, tracked)}${(s.byUtmSource || []).length ? `<h3 class="adv-sub">UTM sources.</h3>${hBars(s.byUtmSource, tracked)}` : ""}</section>
    </div>
    ${(s.recentClicks || []).length ? `<section class="adv-panel"><h3>Recent clicks${activeFilters.length ? ` (${recent.length} matching)` : ""}.</h3>
      ${recent.length ? `<div class="recent-wrap" tabindex="0" aria-label="Recent clicks, scroll sideways for more"><table><thead><tr><th>When</th><th>Where</th><th>Referrer</th><th>Device</th></tr></thead>
      <tbody>${recent.slice(0, 10).map((c) => `<tr>
        <td>${new Date(c.at).toLocaleString()}</td>
        <td>${esc([c.city, c.region, c.country ? countryLabel(c.country) : ""].filter(Boolean).join(", ") || "Unknown")}</td>
        <td>${esc(c.referrerHost || "Direct")}</td>
        <td>${esc([c.device, c.browser, c.os].filter(Boolean).join(" · "))}</td></tr>`).join("")}</tbody></table></div>`
      : `<p class="hint">No recent clicks match the selected filter.</p>`}</section>`
      : `<p class="hint">No clicks yet — share your short link and visits will appear here in real time.</p>`}
    <div class="chart-tooltip" hidden></div>`;

  // highlight active filter rows/segments
  for (const [group, value] of activeFilters) {
    root.querySelectorAll(`[data-filter-group="${group}"]`).forEach((el) => {
      el.classList.toggle("filter-active", el.dataset.filterValue === value);
      el.classList.toggle("filter-dim", el.dataset.filterValue !== value);
    });
  }
  animateCounters(root);

  root.querySelectorAll("[data-range]").forEach((b) => b.addEventListener("click", () => {
    st.range = b.dataset.range; hydrateAdvancedStats(id);
  }));
  root.querySelectorAll("[data-chart]").forEach((b) => b.addEventListener("click", () => {
    st.chart = b.dataset.chart; if (st.range !== "24h") st.range = "24h";
    hydrateAdvancedStats(id);
  }));
  root.querySelector("[data-adv-copy]")?.addEventListener("click", () =>
    copyText(statsSummaryText(s, range)));
  root.querySelector("[data-adv-refresh]")?.addEventListener("click", async (e) => {
    const btn = e.currentTarget;
    btn.disabled = true; btn.textContent = "↻ Refreshing…";
    try { st.s = await st.onRefresh(); showToast("✓ Stats refreshed"); }
    catch (err) { showToast("Couldn't refresh stats"); }
    hydrateAdvancedStats(id);
  });
  const toggleFilter = (el) => {
    const g = el.dataset.filterGroup, v = el.dataset.filterValue;
    st.filters[g] = st.filters[g] === v ? null : v;
    hydrateAdvancedStats(id);
  };
  root.querySelectorAll("[data-filter-group]").forEach((el) => {
    el.addEventListener("click", () => toggleFilter(el));
    el.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === " ") { e.preventDefault(); toggleFilter(el); }
    });
  });
  root.querySelectorAll("[data-clear-filter]").forEach((b) =>
    b.addEventListener("click", () => { st.filters[b.dataset.clearFilter] = null; hydrateAdvancedStats(id); }));
  root.querySelector("[data-clear-all]")?.addEventListener("click", () => {
    st.filters = {}; hydrateAdvancedStats(id);
  });
  // tooltips (hover + tap)
  const tip = root.querySelector(".chart-tooltip");
  const showTip = (el, x, y) => {
    tip.textContent = el.dataset.tip; tip.hidden = false;
    const r = root.getBoundingClientRect();
    const tw = tip.offsetWidth, th = tip.offsetHeight;
    tip.style.left = Math.max(4, Math.min(x - r.left + 12, r.width - tw - 4)) + "px";
    const above = y - r.top - th - 10;
    tip.style.top = (above >= 4 ? above : y - r.top + 16) + "px";
  };
  root.querySelectorAll("[data-tip]").forEach((el) => {
    el.addEventListener("pointerenter", (e) => showTip(el, e.clientX, e.clientY));
    el.addEventListener("pointermove", (e) => showTip(el, e.clientX, e.clientY));
    el.addEventListener("pointerleave", () => { tip.hidden = true; });
    el.addEventListener("focus", () => {
      const r = el.getBoundingClientRect(); showTip(el, r.left + r.width / 2, r.top);
    });
    el.addEventListener("blur", () => { tip.hidden = true; });
  });
}

async function viewDashboard() {
  if (!me) { if (hasLoggedInHint() || getSessionToken()) { app.innerHTML = "<p class=\"hint\">Loading your links…</p>"; return; } navigate("/login"); return; }
  const pro = hasPro(), biz = hasBusiness();
  const lockPro = pro ? "" : "disabled";
  const lockBiz = biz ? "" : "disabled";
  const proTag = pro ? "" : tierBadge("pro");
  const bizTag = biz ? "" : tierBadge("business");
  app.innerHTML = `
  <div class="row-between">
    <h1 class="page">My Links</h1>
    ${planBadge(me.plan)}
  </div>
  <p class="hint">Your shortened links. Create new ones on the <a href="/create">Create Link</a> page.</p>
  <section class="card">
    <div class="row-between"><h2>Your links</h2>
      <span class="actions">
        <input id="link-search" type="search" placeholder="Search links…" style="max-width:220px">
        ${pro ? '<a class="button-like small" href="/api/export/links.csv" download>⬇ Export CSV</a>'
              : '<a class="button-like small" href="/pricing">🔒 Export CSV · Pro</a>'}
      </span></div>
    <div id="links-area"><p class="hint">Loading…</p></div>
  </section>`;
  document.getElementById("link-search").addEventListener("input", loadMyLinks);
  loadMyLinks();
}

// Create: only the Create a short link card.
async function viewCreate() {
  if (!me) { if (hasLoggedInHint() || getSessionToken()) { app.innerHTML = "<p class=\"hint\">Loading create…</p>"; return; } navigate("/login"); return; }
  const pro = hasPro(), biz = hasBusiness();
  const lockPro = pro ? "" : "disabled";
  const lockBiz = biz ? "" : "disabled";
  const proTag = pro ? "" : tierBadge("pro");
  const bizTag = biz ? "" : tierBadge("business");
  app.innerHTML = `
  <div class="row-between">
    <h1 class="page">Create Link</h1>
    ${planBadge(me.plan)}
  </div>
  <section class="card">
    <h2>Create a short link</h2>
    <form id="create-form">
      <label for="c-url">Long URL</label>
      <input id="c-url" type="url" required placeholder="https://example.com/a/very/long/page">
      <label for="c-alias">Custom alias ${proTag}</label>
      <input id="c-alias" ${lockPro} placeholder="my-promo" maxlength="40">
      <label for="c-title">Title ${proTag}</label>
      <input id="c-title" ${lockPro} placeholder="June campaign landing page">
      <div class="shorten-row" style="margin-top:6px">
        <div style="flex:1"><label for="c-password">Link password ${proTag}</label>
          <input id="c-password" ${lockPro} type="text" placeholder="Optional"></div>
        <div style="flex:1"><label for="c-expiry">Expires ${proTag}</label>
          <input id="c-expiry" ${lockPro} type="date"></div>
        <div style="flex:1"><label for="c-limit">Click limit ${proTag}</label>
          <input id="c-limit" ${lockPro} type="number" min="1" placeholder="Optional"></div>
      </div>
      <fieldset class="geo-box ${biz ? "" : "locked"}">
        <legend>🗓️ Link scheduling ${bizTag}</legend>
        <p class="hint">Activate and deactivate this link automatically.</p>
        <div class="shorten-row">
          <div style="flex:1"><label for="c-activate">Activate at</label>
            <input id="c-activate" ${lockBiz} type="datetime-local"></div>
          <div style="flex:1"><label for="c-deactivate">Deactivate at</label>
            <input id="c-deactivate" ${lockBiz} type="datetime-local"></div>
        </div>
      </fieldset>
      <fieldset class="geo-box ${biz ? "" : "locked"}">
        <legend>🌍 Geo redirects ${bizTag}</legend>
        <p class="hint">Send visitors from a country, region or city to a different link.
           Most specific match wins: city → region → country.</p>
        <div id="geo-rules"></div>
        <button type="button" id="add-geo" ${lockBiz}>+ Add geo rule</button>
      </fieldset>
      <fieldset class="geo-box ${biz ? "" : "locked"}">
        <legend>📱 Device redirects ${bizTag}</legend>
        <label>Android destination</label><input id="c-android" ${lockBiz} type="url" placeholder="https://play.google.com/…">
        <label>iPhone / iOS destination</label><input id="c-ios" ${lockBiz} type="url" placeholder="https://apps.apple.com/…">
        <label>Desktop destination</label><input id="c-desktop" ${lockBiz} type="url" placeholder="https://example.com/desktop">
      </fieldset>
      <label style="display:flex;gap:8px;align-items:center;margin-top:14px">
        <input id="c-inapp" type="checkbox" style="width:auto"> Show “open in Chrome/Safari” page inside in-app browsers (Instagram, TikTok…)</label>
      <fieldset class="geo-box ${pro ? "" : "locked"}">
        <legend>🔀 A/B rotation ${proTag}</legend>
        <label>Variant B destination</label><input id="c-ab-url" ${lockPro} type="url" placeholder="https://example.com/variant-b">
        <label>% of clicks to variant B</label><input id="c-ab-weight" ${lockPro} type="number" min="0" max="100" value="50">
      </fieldset>
      <fieldset class="geo-box ${biz ? "" : "locked"}">
        <legend>🌐 Custom domain ${bizTag}</legend>
        <label>Custom domain <span class="optional">(verified domains only — manage in <a href="/settings">Settings</a>)</span></label>
        <input id="c-domain" ${lockBiz} placeholder="go.yourbrand.com">
      </fieldset>
      <div id="create-msg"></div>
      <button class="primary" style="margin-top:18px;padding:13px 26px">Shorten link</button>
    </form>
  </section>

  <section class="card">
    <h2>⚡ Bulk shorten ${bizTag}</h2>
    ${biz ? `<textarea id="bulk-urls" rows="4" placeholder="One URL per line (up to 100)"></textarea>
    <div id="bulk-msg"></div>
    <button id="bulk-btn" style="margin-top:10px">Shorten all</button>`
      : lockNote("business", "Bulk shortening")}
  </section>`;
  // Prefill from UTM builder (Tools page) if handed over.
  try {
    const utmUrl = sessionStorage.getItem("sniplink-utm-url");
    if (utmUrl) {
      sessionStorage.removeItem("sniplink-utm-url");
      const input = document.getElementById("c-url");
      if (input) { input.value = utmUrl; input.focus(); }
    }
  } catch {}

  document.getElementById("add-geo")?.addEventListener("click", () =>
    document.getElementById("geo-rules").appendChild(geoRuleRow()));

  document.getElementById("create-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const msg = document.getElementById("create-msg");
    const body = { url: document.getElementById("c-url").value,
      openInBrowser: document.getElementById("c-inapp")?.checked || false };
    if (pro) {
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
      if (document.getElementById("c-ab-url").value) {
        body.abVariantUrl = document.getElementById("c-ab-url").value;
        body.abWeight = Number(document.getElementById("c-ab-weight").value || 50);
      }
    }
    if (biz) {
      const geo = collectGeoRules();
      if (geo.length) body.geoRedirects = geo;
      const device = {};
      if (document.getElementById("c-android").value) device.android = document.getElementById("c-android").value;
      if (document.getElementById("c-ios").value) device.ios = document.getElementById("c-ios").value;
      if (document.getElementById("c-desktop").value) device.desktop = document.getElementById("c-desktop").value;
      if (Object.keys(device).length) body.deviceRedirects = device;
      if (document.getElementById("c-domain").value.trim())
        body.customDomain = document.getElementById("c-domain").value.trim();
      const activate = document.getElementById("c-activate").value;
      const deactivate = document.getElementById("c-deactivate").value;
      if (activate) body.activateAt = new Date(activate).toISOString();
      if (deactivate) body.deactivateAt = new Date(deactivate).toISOString();
    }
    try {
      const { link } = await api("/api/links", { method: "POST", body });
      msg.innerHTML = `<div class="result">Created — tap to copy:
        ${shortLinkHtml(link.shortUrl)}</div>`;
      e.target.reset();
      const geoBox = document.getElementById("geo-rules");
      if (geoBox) geoBox.innerHTML = "";
      msg.innerHTML += `<p class="hint"><a href="/dashboard">View in My Links →</a></p>`;
    } catch (err) { msg.innerHTML = errorBox(err.message); }
  });

  document.getElementById("bulk-btn")?.addEventListener("click", async () => {
    const msg = document.getElementById("bulk-msg");
    const urls = document.getElementById("bulk-urls").value
      .split("\n").map((s) => s.trim()).filter(Boolean);
    try {
      const data = await api("/api/bulk", { method: "POST", body: { urls } });
      msg.innerHTML = `<div class="result">${data.links.map((l) =>
        `<div>${shortLinkHtml(l.shortUrl)}
         <span class="hint">→ ${esc(l.url)}</span></div>`).join("")}
        ${(data.errors || []).map((e) => `<div class="error">${esc(e.url)}: ${esc(e.error)}</div>`).join("")}</div>`;
      msg.innerHTML += `<p class="hint"><a href="/dashboard">View in My Links →</a></p>`;
    } catch (err) { msg.innerHTML = errorBox(err.message); }
  });
}

// Tools: UTM builder, link-in-bio.
async function viewTools() {
  if (!me) { if (hasLoggedInHint() || getSessionToken()) { app.innerHTML = "<p class=\"hint\">Loading tools…</p>"; return; } navigate("/login"); return; }
  const pro = hasPro();
  const proTag = pro ? "" : tierBadge("pro");
  app.innerHTML = `
  <div class="row-between">
    <h1 class="page">Tools</h1>
    ${planBadge(me.plan)}
  </div>
  <section class="card">
    <h2>🎯 UTM builder ${proTag}</h2>
    ${pro ? `<p class="hint">Tag a destination URL with campaign parameters, then shorten it.</p>
    <form id="utm-form">
      <label for="utm-url">Destination URL</label>
      <input id="utm-url" type="url" required placeholder="https://example.com/landing">
      <div class="shorten-row">
        <div style="flex:1"><label for="utm-source">Source</label>
          <input id="utm-source" placeholder="instagram"></div>
        <div style="flex:1"><label for="utm-medium">Medium</label>
          <input id="utm-medium" placeholder="social"></div>
        <div style="flex:1"><label for="utm-campaign">Campaign</label>
          <input id="utm-campaign" placeholder="june-promo"></div>
      </div>
      <div class="shorten-row">
        <div style="flex:1"><label for="utm-term">Term <span class="optional">(optional)</span></label>
          <input id="utm-term" placeholder="running+shoes"></div>
        <div style="flex:1"><label for="utm-content">Content <span class="optional">(optional)</span></label>
          <input id="utm-content" placeholder="banner-a"></div>
      </div>
      <div id="utm-msg"></div>
      <button class="primary" style="margin-top:16px">Build UTM URL</button>
    </form>` : lockNote("pro", "The UTM builder")}
  </section>

  <section class="card">
    <h2>🔗 Link-in-bio page ${proTag}</h2>
    ${pro ? `<p class="hint">Publish your chosen links at sniplink.xyz/bio/yourname.</p>
    <form id="bio-form">
      <label>Username</label><input id="bio-username" placeholder="yourname" required>
      <label>Page title</label><input id="bio-title" placeholder="Your name / brand">
      <label>Bio text</label><input id="bio-text" placeholder="What you do, in one line">
      <label>Link aliases to show <span class="optional">(comma-separated, in order)</span></label>
      <input id="bio-links" placeholder="promo, shop, whatsapp">
      <div id="bio-msg"></div>
      <button class="primary" style="margin-top:12px">Save bio page</button>
    </form>` : lockNote("pro", "The link-in-bio page")}
  </section>`;


  document.getElementById("utm-form")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const msg = document.getElementById("utm-msg");
    const body = { url: document.getElementById("utm-url").value.trim() };
    for (const k of ["source", "medium", "campaign", "term", "content"]) {
      const v = document.getElementById(`utm-${k}`).value.trim();
      if (v) body[k] = v;
    }
    try {
      const data = await api("/api/utm/build", { method: "POST", body });
      const built = data.url || data.utmUrl || data.result || "";
      if (!built) throw new Error("No URL returned.");
      msg.innerHTML = `<div class="result"><div>Your UTM URL:</div>
        <a href="${esc(built)}" target="_blank" rel="noopener">${esc(built)}</a>
        <div class="actions" style="margin-top:10px">
          <button type="button" id="utm-copy">Copy</button>
          <button type="button" id="utm-use">Use in link creator →</button>
        </div></div>`;
      document.getElementById("utm-copy").addEventListener("click", () => copyText(built));
      document.getElementById("utm-use").addEventListener("click", () => {
        try { sessionStorage.setItem("sniplink-utm-url", built); } catch {}
        navigate("/create");
      });
    } catch (err) { msg.innerHTML = errorBox(err.message); }
  });

  if (pro) loadBio();
}

// Settings: team, custom domains, password, account security, API access.
async function viewSettings() {
  if (!me) { if (hasLoggedInHint() || getSessionToken()) { app.innerHTML = "<p class=\"hint\">Loading settings…</p>"; return; } navigate("/login"); return; }
  const pro = hasPro(), biz = hasBusiness();
  const lockPro = pro ? "" : "disabled";
  const lockBiz = biz ? "" : "disabled";
  const proTag = pro ? "" : tierBadge("pro");
  const bizTag = biz ? "" : tierBadge("business");
  app.innerHTML = `
  <div class="row-between">
    <h1 class="page">Settings</h1>
    ${planBadge(me.plan)}
  </div>
  <section class="card">
    <h2>👥 Team ${bizTag}</h2>
    <div id="team-area"><p class="hint">Loading…</p></div>
  </section>

  <section class="card">
    <h2>🌐 Custom domains ${bizTag}</h2>
    ${biz ? `<p class="hint">Use your own domain (e.g. go.yourbrand.com) for branded short links.
      Add the domain, publish the TXT record we give you to prove ownership, verify,
      then point the domain at SnipLink with a CNAME to sniplink.xyz. Final activation
      on Cloudflare (custom hostname) may also be required before links resolve on it.</p>
    <div id="domains-area"><p class="hint">Loading…</p></div>
    <form id="domain-form"><label>Domain</label>
      <input id="domain-input" placeholder="go.yourbrand.com" required>
      <div id="domain-msg"></div>
      <button class="primary" style="margin-top:12px">Add domain</button></form>`
      : lockNote("business", "Custom domains")}
  </section>

  <section class="card">
    <h2>🔐 Password</h2>
    <div id="password-area"><p class="hint">Loading…</p></div>
  </section>

  <section class="card">
    <h2>🛡️ Account security</h2>
    <div id="security-area"><p class="hint">Loading…</p></div>
  </section>

  <section class="card">
    <h2>🔑 API access ${bizTag}</h2>
    ${biz ? `<p class="hint">Create links from your own tools:
      <code>POST /api/links</code> with header <code>x-api-key: YOUR_KEY</code></p>
    <div id="api-keys"></div>
    <div class="actions" style="margin-top:12px">
      <button id="new-key">Generate API key</button>
    </div>
    <div id="key-msg"></div>` : lockNote("business", "API access")}
  </section>

  <section class="card">
    <h2>👋 Log out</h2>
    <p class="hint">Signed in as ${esc(me.email)}. Logging out ends this
      browser's session; your links keep working.</p>
    <button id="settings-logout" style="margin-top:8px">Log out</button>
  </section>

  <section class="card" style="border-color:#fecaca">
    <h2>⚠️ Danger zone</h2>
    <div id="delete-account-area"></div>
  </section>`;
  document.getElementById("settings-logout")
    .addEventListener("click", doLogout);
  loadDeleteAccount();
  loadPassword();
  loadSecurity();
  loadTeam();
  if (biz) { loadApiKeys(); loadDomains(); }
}



// ---------- delete account (danger zone) ----------
function loadDeleteAccount() {
  const area = document.getElementById("delete-account-area");
  if (!area || !me) return;
  if (me.role === "admin") {
    area.innerHTML = `<p class="hint"><strong>Delete account</strong> is
      disabled for admin accounts to protect the platform. Transfer admin
      access first, or contact
      <a href="mailto:support@sniplink.xyz">support@sniplink.xyz</a>.</p>`;
    return;
  }
  const hasPassword = !!me.hasPassword;
  const has2fa = !!me.twoFactorEnabled;
  area.innerHTML = `
    <p class="hint"><strong>Delete account.</strong> This permanently deletes
      your account, all your short links, link-in-bio page, custom domains
      and team memberships. This cannot be undone.</p>
    <form id="delete-account-form">
      <label for="delete-confirm">Type DELETE to confirm</label>
      <input id="delete-confirm" autocomplete="off" placeholder="DELETE" required>
      ${hasPassword ? `<label for="delete-password">Your password${has2fa
        ? " (or use a 2FA code below)" : ""}</label>
      <input id="delete-password" type="password"
        autocomplete="current-password">` : ""}
      ${has2fa ? `<label for="delete-code">Authenticator / backup code${hasPassword
        ? " (or use your password above)" : ""}</label>
      <input id="delete-code" inputmode="numeric" autocomplete="one-time-code"
        placeholder="6-digit code">` : ""}
      ${!hasPassword && !has2fa ? `<p class="hint">You signed up with Google,
        so typing DELETE is enough to confirm.</p>` : ""}
      <div id="delete-account-msg"></div>
      <button class="danger" id="delete-account-btn" disabled
        style="margin-top:14px">Permanently delete my account</button>
    </form>`;
  const confirmInput = document.getElementById("delete-confirm");
  const btn = document.getElementById("delete-account-btn");
  confirmInput.addEventListener("input", () => {
    btn.disabled = confirmInput.value !== "DELETE";
  });
  document.getElementById("delete-account-form")
    .addEventListener("submit", async (e) => {
      e.preventDefault();
      const msg = document.getElementById("delete-account-msg");
      if (confirmInput.value !== "DELETE") {
        msg.innerHTML = errorBox("Type DELETE to confirm account deletion.");
        return;
      }
      if (!confirm("Permanently delete your SnipLink account and all " +
          "your links? This cannot be undone.")) return;
      btn.disabled = true;
      try {
        await api("/api/account/delete", { method: "POST", body: {
          confirm: "DELETE",
          password: hasPassword
            ? document.getElementById("delete-password").value : undefined,
          code: has2fa
            ? document.getElementById("delete-code").value.trim() : undefined,
        } });
        me = null; clearSessionToken(); setLoggedInHint(false);
        try { localStorage.removeItem("sniplink-me"); } catch {}
        renderNav(); navigate("/");
        showToast("Your account has been deleted.");
      } catch (err) {
        btn.disabled = confirmInput.value !== "DELETE";
        msg.innerHTML = errorBox(err.message);
      }
    });
}

// ---------- password: create (Google-only) / change ----------
async function loadPassword() {
  const area = document.getElementById("password-area");
  if (!area) return;
  let hasPassword = me && me.hasPassword;
  if (typeof hasPassword !== "boolean") {
    try { hasPassword = !!(await api("/api/account/2fa")).hasPassword; }
    catch (err) { area.innerHTML = errorBox(err.message); return; }
  }
  area.innerHTML = `
    <p class="hint">${hasPassword
      ? "Change the password you use to sign in with your email. Other signed-in sessions will be signed out."
      : "You signed up with Google and don't have a password yet. Create one to also sign in with your email and password. Other signed-in sessions will be signed out."}</p>
    <form id="password-form">
      ${hasPassword ? `<label for="password-current">Current password</label>
      <input id="password-current" type="password" autocomplete="current-password" required>` : ""}
      <label for="password-new">New password</label>
      <input id="password-new" type="password" autocomplete="new-password"
        minlength="8" required placeholder="At least 8 characters">
      <label for="password-confirm">Confirm new password</label>
      <input id="password-confirm" type="password" autocomplete="new-password"
        minlength="8" required>
      <div id="password-msg"></div>
      <button class="primary" style="margin-top:14px">${hasPassword
        ? "Change password" : "Create password"}</button>
    </form>`;
  document.getElementById("password-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const msg = document.getElementById("password-msg");
    const newPassword = document.getElementById("password-new").value;
    if (newPassword.length < 8) {
      msg.innerHTML = errorBox("Password must be at least 8 characters."); return;
    }
    if (newPassword !== document.getElementById("password-confirm").value) {
      msg.innerHTML = errorBox("New passwords do not match."); return;
    }
    try {
      const data = await api("/api/account/password", { method: "POST", body: {
        currentPassword: hasPassword
          ? document.getElementById("password-current").value : undefined,
        newPassword } });
      if (me) {
        me.hasPassword = true;
        try { localStorage.setItem("sniplink-me", JSON.stringify(me)); } catch {}
      }
      await loadPassword();
      const done = document.getElementById("password-msg");
      if (done) done.innerHTML = `<p class="success">✅ Password ${data.created
        ? "created" : "changed"}. Other signed-in sessions were signed out.</p>`;
      loadSecurity();
    } catch (err) { msg.innerHTML = errorBox(err.message); }
  });
}

// ---------- account security: 2FA + sign-in alerts ----------
async function loadSecurity() {
  const area = document.getElementById("security-area");
  if (!area) return;
  let s;
  try { s = await api("/api/account/2fa"); }
  catch (err) { area.innerHTML = errorBox(err.message); return; }
  const fmtLogin = (l) => l ? `${new Date(l.at).toLocaleString()} · ` +
    `${esc([l.city, l.region, l.country].filter(Boolean).join(", ") || "Unknown location")} · ` +
    `${esc(l.device)} · ${esc(l.browser)} on ${esc(l.os)}` : "—";
  const known = (s.knownLogins || []).map((k) =>
    `<li>${esc([k.city, k.region, k.country].filter(Boolean).join(", ") || "Unknown")} — ` +
    `${esc(k.device)} · ${esc(k.browser)} on ${esc(k.os)} ` +
    `<span class="hint">(last seen ${new Date(k.lastSeen).toLocaleDateString()})</span></li>`).join("");
  area.innerHTML = `
    <p class="hint">We email you a <strong>“New sign-in to SnipLink”</strong> alert
      whenever your account signs in from a new country or a new device/browser.
      Questions? <a href="mailto:support@sniplink.xyz">support@sniplink.xyz</a></p>
    <p><strong>Last sign-in:</strong> ${fmtLogin(s.lastLogin)}</p>
    ${known ? `<p style="margin-bottom:4px"><strong>Recognised sign-ins</strong></p>
      <ul style="margin-top:0">${known}</ul>` : ""}
    <hr style="border:0;border-top:1px solid var(--line);margin:18px 0">
    ${s.enabled ? `
      <p>✅ <strong>Two-factor authentication is on</strong>
        ${s.enabledAt ? `since ${new Date(s.enabledAt).toLocaleDateString()}` : ""}.
        Backup codes remaining: <strong>${s.backupCodesRemaining}</strong> of 8.</p>
      <form id="twofa-disable-form">
        ${s.hasPassword ? `<label for="twofa-disable-password">Your password</label>
        <input id="twofa-disable-password" type="password" autocomplete="current-password"
          placeholder="Or enter a code below instead">` : ""}
        <label for="twofa-disable-code">Authenticator or backup code</label>
        <input id="twofa-disable-code" autocomplete="one-time-code" placeholder="123456 or XXXX-XXXX">
        <div id="twofa-disable-msg"></div>
        <button class="danger" style="margin-top:14px">Turn off two-factor authentication</button>
      </form>`
    : `
      <p><strong>Two-factor authentication is off.</strong> Add an authenticator
        app (Google Authenticator, Authy, 1Password…) so a stolen password
        alone can't sign in to your account.</p>
      <div id="twofa-setup-area">
        <button class="primary" id="twofa-setup-btn">Set up two-factor authentication</button>
      </div>`}`;
  document.getElementById("twofa-setup-btn")?.addEventListener("click", async () => {
    const box = document.getElementById("twofa-setup-area");
    try {
      const setup = await api("/api/account/2fa/setup", { method: "POST", body: {} });
      box.innerHTML = `
        <p>1. In your authenticator app choose <strong>Add account → Enter a setup key</strong>
          (account: <strong>${esc(setup.account)}</strong>, issuer: <strong>SnipLink</strong>,
          type: time-based), or
          <a href="${esc(setup.otpauthUrl)}">open this setup link</a> on the device with your app.</p>
        <p>2. Setup key:</p>
        <p class="result" style="font-size:1.15rem;letter-spacing:2px;font-weight:800;word-break:break-all">
          ${esc(setup.manualKey)}</p>
        <div class="actions"><button type="button" id="twofa-copy-key">📋 Copy setup key</button></div>
        <form id="twofa-enable-form">
          <label for="twofa-enable-code">3. Enter the 6-digit code from the app</label>
          <input id="twofa-enable-code" inputmode="numeric" autocomplete="one-time-code"
            pattern="[0-9]{6}" maxlength="6" required placeholder="123456"
            style="font-size:1.4rem;letter-spacing:8px;text-align:center;font-weight:800;max-width:260px">
          <div id="twofa-enable-msg"></div>
          <button class="primary" style="margin-top:14px">Turn on two-factor authentication</button>
        </form>`;
      document.getElementById("twofa-copy-key").addEventListener("click", () =>
        copyText(setup.secret));
      document.getElementById("twofa-enable-code").focus();
      document.getElementById("twofa-enable-form").addEventListener("submit", async (e) => {
        e.preventDefault();
        try {
          const data = await api("/api/account/2fa/enable", { method: "POST", body: {
            code: document.getElementById("twofa-enable-code").value.trim() } });
          const codesText = data.backupCodes.join("\n");
          box.innerHTML = `
            <p class="success">✅ Two-factor authentication is on.</p>
            <p><strong>Save these backup codes now</strong> — they are shown only once.
              Each works once if you lose your authenticator.</p>
            <p class="result" style="font-family:monospace;font-size:1.1rem;line-height:1.9">
              ${data.backupCodes.map(esc).join("<br>")}</p>
            <div class="actions">
              <button type="button" id="backup-copy">📋 Copy backup codes</button>
              <button type="button" id="backup-download">⬇ Download backup codes</button>
              <button type="button" class="primary" id="backup-done">I've saved them</button>
            </div>`;
          document.getElementById("backup-copy").addEventListener("click", () =>
            copyText(codesText));
          document.getElementById("backup-download").addEventListener("click", () => {
            const blob = new Blob(
              ["SnipLink backup codes\nEach code works once. Keep them private.\n\n" + codesText + "\n"],
              { type: "text/plain" });
            const a = document.createElement("a");
            a.href = URL.createObjectURL(blob);
            a.download = "sniplink-backup-codes.txt";
            a.click();
            URL.revokeObjectURL(a.href);
          });
          document.getElementById("backup-done").addEventListener("click", loadSecurity);
        } catch (err) {
          document.getElementById("twofa-enable-msg").innerHTML = errorBox(err.message);
        }
      });
    } catch (err) { box.innerHTML = errorBox(err.message); }
  });
  document.getElementById("twofa-disable-form")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    if (!confirm("Turn off two-factor authentication? Your account will sign in with password or Google only."))
      return;
    try {
      await api("/api/account/2fa/disable", { method: "POST", body: {
        password: document.getElementById("twofa-disable-password")?.value || "",
        code: document.getElementById("twofa-disable-code").value.trim() } });
      if (me) me.twoFactorEnabled = false;
      loadSecurity();
    } catch (err) {
      document.getElementById("twofa-disable-msg").innerHTML = errorBox(err.message);
    }
  });
}

async function loadTeam() {
  const area = document.getElementById("team-area");
  if (!area) return;
  const biz = hasBusiness();
  let data = null;
  try { data = await api("/api/team"); } catch (err) {
    area.innerHTML = biz ? errorBox(err.message) : lockNote("business", "Team accounts");
    return;
  }
  const team = data.team || data;
  const members = data.members || team.members || (Array.isArray(data) ? data : []);
  const invites = data.invites || team.invites || [];
  const ownerEmail = data.owner?.email || team.owner?.email || data.ownerEmail || team.ownerEmail || "";
  const myRole = data.role || team.role || data.myRole || "";
  const isOwner = data.isOwner === true || team.isOwner === true || myRole === "owner"
    || (ownerEmail && me && ownerEmail.toLowerCase() === me.email.toLowerCase());
  const hasWorkspace = members.length > 0 || !!ownerEmail || !!data.team || !!myRole;
  if (!biz && !hasWorkspace) { area.innerHTML = lockNote("business", "Team accounts"); return; }
  const canManage = biz && (isOwner || myRole === "admin" || (!ownerEmail && !myRole));
  const memberRow = (m) => {
    const email = m.email || m.userEmail || "";
    return `<div class="row-between" style="padding:8px 0;border-bottom:1px solid var(--line)">
      <span><strong>${esc(m.name || email)}</strong>
        ${m.name ? `<span class="hint" style="display:block">${esc(email)}</span>` : ""}
        <span class="badge free">${esc(m.role || "member")}</span>
        ${m.status && m.status !== "active" ? `<span class="badge free">${esc(m.status)}</span>` : ""}</span>
      ${canManage && email && email.toLowerCase() !== (me?.email || "").toLowerCase()
        && email.toLowerCase() !== ownerEmail.toLowerCase()
        ? `<button class="small danger" data-team-remove="${esc(email)}">Remove</button>` : ""}
    </div>`;
  };
  area.innerHTML = `
    ${!canManage ? `<p class="hint">You're a member of ${ownerEmail
      ? `<strong>${esc(ownerEmail)}</strong>'s` : "a shared"} SnipLink workspace.
      Links you create here belong to the workspace; the workspace owner manages
      members and billing.</p>` : `<p class="hint">Invite teammates to share this
      workspace. They'll be able to work with the team's links.</p>`}
    ${ownerEmail ? `<div class="row-between" style="padding:8px 0;border-bottom:1px solid var(--line)">
      <span><strong>${esc(ownerEmail)}</strong> <span class="badge business">owner</span></span></div>` : ""}
    ${members.length ? members.map(memberRow).join("")
      : '<p class="hint">No team members yet.</p>'}
    ${invites.length ? `<h3 style="margin-top:16px">Pending invites</h3>${invites.map(memberRow).join("")}` : ""}
    ${canManage ? `<form id="team-invite-form" style="margin-top:16px">
      <label for="team-email">Invite by email</label>
      <div class="shorten-row">
        <input id="team-email" type="email" required placeholder="teammate@example.com" style="flex:2">
        <select id="team-role" style="flex:1" aria-label="Team role">
          <option value="member">Member</option>
          <option value="admin">Admin</option>
        </select>
        <button class="primary" type="submit">Send invite</button>
      </div>
      <div id="team-msg"></div>
    </form>` : ""}`;
  area.querySelectorAll("[data-team-remove]").forEach((b) =>
    b.addEventListener("click", async () => {
      if (!confirm(`Remove ${b.dataset.teamRemove} from the team?`)) return;
      try {
        await api(`/api/team/members/${encodeURIComponent(b.dataset.teamRemove)}`,
          { method: "DELETE" });
        loadTeam();
      } catch (err) { alert(err.message); }
    }));
  document.getElementById("team-invite-form")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const msg = document.getElementById("team-msg");
    try {
      await api("/api/team/invite", { method: "POST", body: {
        email: document.getElementById("team-email").value.trim(),
        role: document.getElementById("team-role").value } });
      msg.innerHTML = '<p class="success">Invite sent ✓</p>';
      setTimeout(loadTeam, 600);
    } catch (err) { msg.innerHTML = errorBox(err.message); }
  });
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
    area.innerHTML = `<div class="links-table-wrap" tabindex="0" aria-label="Your links, scroll sideways for more"><table>
      <thead><tr><th>Short link</th><th>Destination</th><th>Clicks</th>
      <th>Created</th><th>Actions</th></tr></thead><tbody>
      ${shown.map((l) => `<tr>
        <td>${shortLinkHtml(l.shortUrl,"/"+l.alias)}
          ${l.banned ? '<span class="badge banned">Banned</span>' : ""}
          ${l.hasPassword ? "🔒" : ""}${(l.geoRedirects || []).length ? " 🌍" : ""}${l.activateAt || l.deactivateAt ? " 🗓️" : ""}
          ${l.title ? `<div class="dest">${esc(l.title)}</div>` : ""}</td>
        <td><div class="dest">${esc(l.url)}</div></td>
        <td><strong>${l.clicks}</strong></td>
        <td>${new Date(l.createdAt).toLocaleDateString()}</td>
        <td><div class="actions">
          <button class="small" data-copy="${esc(l.shortUrl)}">Copy</button>
          <button class="small" data-stats="${esc(l.alias)}">📊 Stats</button>
          <button class="small" data-qr="${esc(l.alias)}">QR</button>
          ${hasPro() ? `<button class="small" data-edit="${esc(l.alias)}">Edit</button>
          <a class="button-like small" href="/api/links/${encodeURIComponent(l.alias)}/export.csv" download>CSV</a>` : ""}
          <button class="small danger" data-delete="${esc(l.alias)}">Delete</button>
        </div></td></tr>
        <tr id="detail-${esc(l.alias)}" hidden><td colspan="5" class="link-detail-cell"></td></tr>`).join("")}
      </tbody></table></div>`;

    area.querySelectorAll("[data-delete]").forEach((b) =>
      b.addEventListener("click", async () => {
        if (!confirm(`Delete /${b.dataset.delete}? This can't be undone.`)) return;
        await api(`/api/my/links/${b.dataset.delete}`, { method: "DELETE" });
        loadMyLinks();
      }));
    area.querySelectorAll("[data-stats]").forEach((b) =>
      b.addEventListener("click", () => toggleStats(b.dataset.stats)));
    area.querySelectorAll("[data-qr]").forEach((b) =>
      b.addEventListener("click", () => showQr(b.dataset.qr)));
    area.querySelectorAll("[data-edit]").forEach((b) =>
      b.addEventListener("click", () => toggleEdit(b.dataset.edit, links)));
  } catch (err) { area.innerHTML = errorBox(err.message); }
}

function showQr(alias) {
  const row = document.getElementById(`detail-${alias}`);
  if (!row.hidden && row.dataset.mode === "qr") { row.hidden = true; return; }
  row.hidden = false; row.dataset.mode = "qr";
  const base = `/api/qr/${encodeURIComponent(alias)}`;
  row.firstElementChild.innerHTML = `
    <div class="qr-box">
      <img class="qr" id="qr-img-${esc(alias)}" alt="QR code for /${esc(alias)}" src="${base}">
      <div class="qr-controls">
        ${hasPro() ? `
        <label>Foreground colour
          <input type="color" id="qr-color-${esc(alias)}" value="#123a54"></label>
        <label>Background colour
          <input type="color" id="qr-bg-${esc(alias)}" value="#ffffff"></label>
        <label>Size
          <select id="qr-size-${esc(alias)}">
            <option value="256">256 px</option>
            <option value="512" selected>512 px</option>
            <option value="1024">1024 px</option>
          </select></label>
        <div class="actions">
          <button type="button" class="small" id="qr-apply-${esc(alias)}">Apply customisation</button>
          <a class="button-like small" id="qr-download-${esc(alias)}" href="${base}" download>Download QR</a>
        </div>
        <p class="hint">Custom QR colours and sizes are included with Pro.</p>`
        : `<a class="button-like small" href="${base}" download>Download QR</a>
           <p class="hint">Standard QR codes are free on every plan.
             🔒 Custom colours and sizes are a <a href="/pricing"><strong>Pro feature →</strong></a></p>`}
      </div>
    </div>`;
  document.getElementById(`qr-apply-${alias}`)?.addEventListener("click", () => {
    const color = document.getElementById(`qr-color-${alias}`).value.replace("#", "");
    const bgcolor = document.getElementById(`qr-bg-${alias}`).value.replace("#", "");
    const size = document.getElementById(`qr-size-${alias}`).value;
    const src = `${base}?color=${encodeURIComponent(color)}&bgcolor=${encodeURIComponent(bgcolor)}&size=${encodeURIComponent(size)}`;
    document.getElementById(`qr-img-${alias}`).src = src;
    document.getElementById(`qr-download-${alias}`).href = src;
  });
}

async function toggleStats(alias) {
  const row = document.getElementById(`detail-${alias}`);
  if (!row.hidden) { row.hidden = true; return; }
  row.hidden = false;
  row.firstElementChild.innerHTML = "<p class='hint'>Loading stats…</p>";
  try {
    const s = await api(`/api/my/links/${alias}/stats`);
    if (!hasPro()) {
      row.firstElementChild.innerHTML = `
        <div class="stats-grid">
          <div class="stat"><div class="num">${s.clicks}</div><div class="lbl">Total clicks</div></div>
          <div class="stat"><div class="num">${s.lastClickAt
            ? new Date(s.lastClickAt).toLocaleDateString() : "—"}</div>
            <div class="lbl">Last click</div></div>
        </div>
        <div class="upsell">⭐ <strong>Advanced analytics (Pro)</strong> shows country, city,
          referrer, UTM campaign, device and daily trends, with CSV exports.
          <a href="/pricing"><strong>Upgrade to Pro →</strong></a></div>`;
      return;
    }
    row.firstElementChild.innerHTML = renderAdvancedStats(s, { onRefresh: () => api(`/api/my/links/${alias}/stats`) });
  } catch (err) { row.firstElementChild.innerHTML = errorBox(err.message); }
}

function toggleEdit(alias, links) {
  const link = links.find((l) => l.alias === alias);
  const row = document.getElementById(`detail-${alias}`);
  if (!row.hidden && row.dataset.mode === "edit") { row.hidden = true; return; }
  row.hidden = false; row.dataset.mode = "edit";
  const pro = hasPro(), biz = hasBusiness();
  const lockPro = pro ? "" : "disabled", lockBiz = biz ? "" : "disabled";
  const proTag = pro ? "" : tierBadge("pro"), bizTag = biz ? "" : tierBadge("business");
  const localInput = (v) => {
    if (!v) return "";
    const d = new Date(v);
    if (Number.isNaN(d)) return "";
    const pad = (n) => String(n).padStart(2, "0");
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
  };
  row.firstElementChild.innerHTML = `
    <form id="edit-${alias}">
      <label>Destination URL (default for everyone else)</label>
      <input name="url" value="${esc(link.url)}" required>
      <label>Title ${proTag}</label>
      <input name="title" ${lockPro} value="${esc(link.title || "")}">
      <fieldset class="geo-box ${biz ? "" : "locked"}">
        <legend>🗓️ Link scheduling ${bizTag}</legend>
        <div class="shorten-row">
          <div style="flex:1"><label>Activate at</label>
            <input name="activateAt" ${lockBiz} type="datetime-local" value="${localInput(link.activateAt)}"></div>
          <div style="flex:1"><label>Deactivate at</label>
            <input name="deactivateAt" ${lockBiz} type="datetime-local" value="${localInput(link.deactivateAt)}"></div>
        </div>
      </fieldset>
      <fieldset class="geo-box ${biz ? "" : "locked"}">
        <legend>🌍 Geo redirects ${bizTag}</legend>
        <p class="hint">Send visitors from a country, region or city to a different
          destination. Most specific match wins: city → region → country → default.</p>
        <div id="edit-geo-${alias}"></div>
        <button type="button" class="small" id="edit-add-geo-${alias}" ${lockBiz}>+ Add geo rule</button>
      </fieldset>
      <label>Password ${proTag} <span class="optional">(leave blank to keep, type REMOVE to clear)</span></label>
      <input name="password" ${lockPro} placeholder="${link.hasPassword ? "Currently password protected" : "No password"}">
      <label>Expiry date ${proTag} <span class="optional">(optional)</span></label>
      <input name="expiresAt" ${lockPro} type="date" value="${link.expiresAt ? new Date(link.expiresAt).toISOString().slice(0, 10) : ""}">
      <label>Click limit ${proTag} <span class="optional">(optional)</span></label>
      <input name="clickLimit" ${lockPro} type="number" min="1" value="${link.clickLimit || ""}">
      <fieldset class="geo-box ${biz ? "" : "locked"}">
        <legend>📱 Device redirects ${bizTag}</legend>
        <label>Android destination</label>
        <input name="android" ${lockBiz} value="${esc(link.deviceRedirects?.android || "")}">
        <label>iPhone / iOS destination</label>
        <input name="ios" ${lockBiz} value="${esc(link.deviceRedirects?.ios || "")}">
        <label>Desktop destination</label>
        <input name="desktop" ${lockBiz} value="${esc(link.deviceRedirects?.desktop || "")}">
      </fieldset>
      <fieldset class="geo-box ${pro ? "" : "locked"}">
        <legend>🔀 A/B rotation ${proTag}</legend>
        <label>A/B variant B destination</label>
        <input name="abVariantUrl" ${lockPro} value="${esc(link.abVariantUrl || "")}">
        <label>% of clicks to variant B</label>
        <input name="abWeight" ${lockPro} type="number" min="0" max="100" value="${link.abWeight ?? 50}">
      </fieldset>
      <label>Custom domain ${bizTag} <span class="optional">(verified, blank for sniplink.xyz)</span></label>
      <input name="customDomain" ${lockBiz} value="${esc(link.customDomain || "")}">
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
    const body = { url: fd.get("url"), openInBrowser: !!fd.get("openInBrowser") };
    if (pro) {
      body.title = fd.get("title");
      body.abVariantUrl = fd.get("abVariantUrl") || null;
      body.abWeight = Number(fd.get("abWeight") || 50);
      body.expiresAt = fd.get("expiresAt") || null;
      body.clickLimit = fd.get("clickLimit") ? Number(fd.get("clickLimit")) : null;
      const pw = fd.get("password");
      if (pw === "REMOVE") body.password = "";
      else if (pw) body.password = pw;
    }
    if (biz) {
      const device = {};
      for (const k of ["android", "ios", "desktop"])
        if (fd.get(k)) device[k] = fd.get(k);
      body.geoRedirects = collectGeoRules(geoBox);
      body.deviceRedirects = device;
      body.customDomain = fd.get("customDomain") || null;
      body.activateAt = fd.get("activateAt") ? new Date(fd.get("activateAt")).toISOString() : null;
      body.deactivateAt = fd.get("deactivateAt") ? new Date(fd.get("deactivateAt")).toISOString() : null;
    }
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
        ${d.verified ? '<span class="badge business">Verified ✓</span>' : '<span class="badge free">Pending TXT</span>'}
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
      ? `<div class="table-wrap api-wrap" tabindex="0" aria-label="API keys, scroll sideways for more"><table><thead><tr><th>Label</th><th>Created</th><th></th></tr></thead><tbody>
         ${keys.map((k) => `<tr><td>${esc(k.label)}</td>
           <td>${new Date(k.createdAt).toLocaleDateString()}</td>
           <td><button class="small danger" data-revoke="${esc(k.id)}">Revoke</button></td></tr>`).join("")}
         </tbody></table></div>`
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
  if (!me) { if (hasLoggedInHint() || getSessionToken()) { app.innerHTML = "<p class=\"hint\">Loading admin panel…</p>"; return; } navigate("/login"); return; }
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
        <div class="stat"><div class="num">${o.paidUsers ?? o.premiumUsers ?? ((o.proUsers || 0) + (o.businessUsers || 0) + (o.enterpriseUsers || 0))}</div><div class="lbl">Paid users</div></div>
        ${o.proUsers !== undefined ? `<div class="stat"><div class="num">${o.proUsers}</div><div class="lbl">Pro users</div></div>` : ""}
        ${o.businessUsers !== undefined ? `<div class="stat"><div class="num">${o.businessUsers}</div><div class="lbl">Business users</div></div>` : ""}
        ${o.enterpriseUsers !== undefined ? `<div class="stat"><div class="num">${o.enterpriseUsers}</div><div class="lbl">Enterprise users</div></div>` : ""}
        <div class="stat"><div class="num">${o.links}</div><div class="lbl">Links</div></div>
        <div class="stat"><div class="num">${o.totalClicks}</div><div class="lbl">Total clicks</div></div>
        <div class="stat"><div class="num">${o.bannedUsers + o.bannedLinks}</div><div class="lbl">Banned (users+links)</div></div>
      </div>
      ${o.payments.length ? `<section class="card"><h2>Recent payments</h2>
        <div class="table-wrap" tabindex="0" aria-label="Recent payments, scroll sideways for more"><table><thead><tr><th>When</th><th>User</th><th>Plan</th><th>Amount</th><th>Via</th></tr></thead>
        <tbody>${o.payments.map((p) => `<tr>
          <td>${new Date(p.at).toLocaleString()}</td><td>${esc(p.email)}</td>
          <td>${esc(p.plan)}</td><td>${p.currency && p.currency !== "USD" ? esc(p.currency) + " " : "$"}${Number(p.amount).toLocaleString()}</td>
          <td>${esc(p.provider)}</td></tr>`).join("")}</tbody></table></div></section>` : ""}`;
  } catch (err) {
    document.getElementById("admin-overview").innerHTML = errorBox(err.message);
  }

  const showUsers = async () => {
    document.getElementById("tab-users").classList.add("active");
    document.getElementById("tab-links").classList.remove("active");
    const area = document.getElementById("admin-area");
    area.innerHTML = "<p class='hint'>Loading users…</p>";
    const { users } = await api("/api/admin/users");
    area.innerHTML = `<div class="table-wrap" tabindex="0" aria-label="Table, scroll sideways for more"><table>
      <thead><tr><th>User</th><th>Plan</th><th>Links</th><th>Clicks</th>
      <th>Joined</th><th>Actions</th></tr></thead><tbody>
      ${users.map((u) => `<tr>
        <td><strong>${esc(u.name)}</strong>
          ${u.role === "admin" ? '<span class="badge admin">Admin</span>' : ""}
          ${u.banned ? '<span class="badge banned">Banned</span>' : ""}
          <div class="dest">${esc(u.email)}</div></td>
        <td>${planBadge(u.plan)}
          ${u.planExpiresAt ? `<div class="dest">until ${new Date(u.planExpiresAt).toLocaleDateString()}</div>` : ""}</td>
        <td>${u.linkCount}</td><td>${u.totalClicks}</td>
        <td>${new Date(u.createdAt).toLocaleDateString()}</td>
        <td><div class="actions">
          <select data-plan-select="${u.id}" aria-label="Plan for ${esc(u.email)}" style="width:auto;padding:7px 9px">
            ${["free", "pro", "business", "enterprise"].map((t) =>
              `<option value="${t}" ${normPlan(u.plan) === t ? "selected" : ""}>${PLAN_LABEL[t].replace(/^\S+\s/, "")}</option>`).join("")}
          </select>
          <button class="small" data-grant-plan="${u.id}">Grant plan</button>
          ${normPlan(u.plan) !== "free"
            ? `<button class="small" data-revoke-plan="${u.id}">Revoke</button>` : ""}
          ${u.role !== "admin" ? (u.banned
            ? `<button class="small" data-act="unban" data-id="${u.id}">Unban</button>`
            : `<button class="small danger" data-act="ban" data-id="${u.id}">Ban user</button>`) : ""}
        </div></td></tr>`).join("")}
      </tbody></table></div>`;
    const grantPlan = async (id, plan) => {
      await api(`/api/admin/users/${id}/grant-plan`, { method: "POST", body: { plan } });
      viewAdmin();
    };
    area.querySelectorAll("[data-grant-plan]").forEach((b) =>
      b.addEventListener("click", () => {
        const sel = area.querySelector(`[data-plan-select="${b.dataset.grantPlan}"]`);
        grantPlan(b.dataset.grantPlan, sel.value).catch((err) => alert(err.message));
      }));
    area.querySelectorAll("[data-revoke-plan]").forEach((b) =>
      b.addEventListener("click", () => {
        if (!confirm("Revoke this user's paid plan and move them to Free?")) return;
        grantPlan(b.dataset.revokePlan, "free").catch((err) => alert(err.message));
      }));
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
      <div class="table-wrap" tabindex="0" aria-label="Table, scroll sideways for more"><table>
      <thead><tr><th>Short link</th><th>Destination</th><th>Owner</th>
      <th>Clicks</th><th>Actions</th></tr></thead><tbody id="link-rows">
      ${links.map((l) => `<tr data-search="${esc((l.alias + " " + l.url + " " + l.ownerEmail).toLowerCase())}">
        <td>${shortLinkHtml(l.shortUrl,"/"+l.alias)}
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
        <p>${shortLinkHtml(l.shortUrl)}
        → <span style="word-break:break-all">${esc(l.url)}</span></p>
        <p class="hint">Owner: <strong>${esc(l.ownerName || "")} ${esc(l.ownerEmail)}</strong> ·
          Created ${new Date(l.createdAt).toLocaleString()} ·
          ${l.hasPassword ? "🔒 Password protected · " : ""}
          ${l.expiresAt ? "Expires " + new Date(l.expiresAt).toLocaleDateString() + " · " : ""}
          ${l.clickLimit ? "Click limit " + l.clickLimit : ""}</p>
        ${renderAdvancedStats(st, { onRefresh: async () => (await api(`/api/admin/links/${alias}`)).stats })}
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
    area.innerHTML = reports.length ? `<div class="table-wrap" tabindex="0" aria-label="Table, scroll sideways for more"><table>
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
    : path === "/dashboard" ? "My Links — SnipLink"
    : path === "/create" ? "Create Link — SnipLink"
    : path === "/tools" ? "Tools — SnipLink"
    : path === "/settings" ? "Settings — SnipLink"
    : path === "/admin" ? "Admin — SnipLink"
    : "SnipLink — Free URL Shortener with Analytics, QR Codes & Geo Targeting";
  window.scrollTo(0, 0);
  if (path === "/" || path === "") return viewHome();
  if (path === "/features") return viewFeatures();
  if (path === "/pricing") return viewPricing();
  if (path === "/signup") return viewSignup();
  if (path === "/login") return viewLogin(params);
  if (path === "/forgot") return viewForgot();
  if (path === "/reset") return viewReset(params);
  if (path === "/dashboard") return viewDashboard();
  if (path === "/create") return viewCreate();
  if (path === "/tools") return viewTools();
  if (path === "/settings") return viewSettings();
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

// Google sign-in handoff: the OAuth callback redirects to
// /login?google=1#session=<token>&next=/dashboard because iOS Safari may
// discard the session cookie set on the cross-site redirect chain. The
// fragment is never sent to the server; strip it from the URL immediately,
// then exchange the token same-origin so the cookie is re-set on a fetch
// response, which Safari persists. The token is also stored for
// Authorization: Bearer fallback if the cookie is dropped again.
async function consumeGoogleSessionFragment() {
  if (!location.hash.startsWith("#session=")) return false;
  const params = new URLSearchParams(location.hash.slice(1));
  const token = params.get("session") || "";
  const nextParam = params.get("next") || "";
  const next = (nextParam === "/admin" || nextParam === "/dashboard")
    ? nextParam : "/dashboard";
  storeSessionToken(token); // bearer fallback even if cookie is dropped
  history.replaceState(null, "", "/login?google=1");
  app.innerHTML = `<section class="card narrow" style="text-align:center">
    <h1 class="page">Signing you in…</h1>
    <p class="hint">One moment while we finish your Google sign-in.</p>
  </section>`;
  try {
    const data = await api("/api/auth/session",
      { method: "POST", body: { token } });
    storeSessionToken(data.sessionToken || token);
    me = data.user;
    renderNav();
    history.replaceState(null, "", next);
    route();
  } catch {
    await loadMe(); // bearer token may still authenticate via /api/me
    if (me) { history.replaceState(null, "", next); route(); return true; }
    history.replaceState(null, "", "/login");
    route();
    const slot = document.getElementById("form-error");
    if (slot) slot.innerHTML = errorBox(
      "Google sign-in didn't finish. Please try again.");
  }
  return true;
}
(async () => {
  try {
    if (location.hash.startsWith("#session=")) {
      if (await consumeGoogleSessionFragment()) return;
    }
    // Paint immediately from cached profile (or logged-out), then refresh
    // auth in background — never block rendering on /api/me.
    try { const c = JSON.parse(localStorage.getItem("sniplink-me") || "null");
      if (c && getSessionToken()) me = c; } catch {}
    renderNav();
    route();
    document.documentElement.classList.remove("booting");
    const before = me && me.id;
    await loadMe();
    if ((me && me.id) !== before || ["/admin","/dashboard","/create","/tools","/settings","/login"].includes(location.pathname)) route();
  } finally { document.documentElement.classList.remove("booting"); }
})();
