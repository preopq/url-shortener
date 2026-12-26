/* SnipLink cookie consent + Google Analytics (GA4) */
(function () {
  var GA_ID = "G-4444PNVX14";
  function loadGA() {
    if (window.__sniplinkGA) return; window.__sniplinkGA = true;
    var s = document.createElement("script");
    s.async = true;
    s.src = "https://www.googletagmanager.com/gtag/js?id=" + GA_ID;
    document.head.appendChild(s);
    window.dataLayer = window.dataLayer || [];
    window.gtag = function () { dataLayer.push(arguments); };
    gtag("js", new Date());
    gtag("config", GA_ID);
  }
  window.__sniplinkLoadGA = loadGA;

  try {
    var saved = localStorage.getItem("sniplink-cookie-consent");
    if (saved === "accepted") loadGA();
    if (saved) return;
  } catch (e) { return; }
  var bar = document.createElement("div");
  bar.setAttribute("role", "dialog");
  bar.setAttribute("aria-label", "Cookie consent");
  bar.style.cssText = "position:fixed;left:12px;right:12px;bottom:max(12px,env(safe-area-inset-bottom));z-index:9999;max-width:720px;margin:0 auto;background:#123a54;color:#fff;border-radius:16px;padding:16px;box-sizing:border-box;max-height:calc(100dvh - 24px);overflow-y:auto;box-shadow:0 16px 40px rgba(0,0,0,.28);font-family:system-ui,-apple-system,'Segoe UI',Roboto,sans-serif";
  bar.innerHTML =
    '<p style="margin:0 0 12px;line-height:1.55;font-size:.95rem">🍪 We use essential cookies to keep you signed in and local storage to remember your preferences. With your consent we also use Google Analytics to understand site usage. No advertising cookies. Read our <a href="/privacy" style="color:#7ec8e3;font-weight:700">Privacy Policy</a>.</p>' +
    '<div style="display:flex;gap:10px;flex-wrap:wrap">' +
    '<button id="cc-accept" style="flex:1 1 150px;min-height:48px;padding:12px;border:0;border-radius:11px;background:#d9a05b;color:#fff;font-weight:800;cursor:pointer;font:inherit">Accept cookies</button>' +
    '<button id="cc-decline" style="flex:1 1 150px;min-height:48px;padding:12px;border:1.5px solid #7ec8e3;border-radius:11px;background:transparent;color:#fff;font-weight:700;cursor:pointer;font:inherit">Decline</button></div>';
  document.body.appendChild(bar);
  function choose(v) {
    if (v === "accepted") loadGA();
    try { localStorage.setItem("sniplink-cookie-consent", v); } catch (e) {}
    bar.remove();
  }
  document.getElementById("cc-accept").addEventListener("click", function () { choose("accepted"); });
  document.getElementById("cc-decline").addEventListener("click", function () { choose("declined"); });
})();
