"use strict";

// --- Geo-redirect helpers (shared logic with 404.html) ---
// Rules: [{ country: "NG", region: "Lagos", city: "Ikeja", url: "https://…" }]
// Most specific match wins: city > region > country > continent > default.
function resolveGeoDestination(defaultUrl, rules, geo) {
  const eq = (a, b) => a && b && String(a).toLowerCase() === String(b).toLowerCase();
  let best = null;
  for (const rule of rules || []) {
    if (rule.country && !eq(rule.country, geo.country)) continue;
    if (rule.continent && !eq(rule.continent, geo.continent)) continue;
    if (rule.region && !eq(rule.region, geo.region)) continue;
    if (rule.city && !eq(rule.city, geo.city)) continue;
    const score = (rule.city ? 8 : 0) + (rule.region ? 4 : 0)
      + (rule.country ? 2 : 0) + (rule.continent ? 1 : 0);
    if (!best || score > best.score) best = { rule, score };
  }
  return best ? best.rule.url : defaultUrl;
}

async function fetchVisitorGeo() {
  try {
    const res = await fetch("https://ipwho.is/", { signal: AbortSignal.timeout(1800) });
    const data = await res.json();
    if (data && data.success) {
      return { country: data.country_code, region: data.region,
        city: data.city, continent: data.continent_code };
    }
  } catch { /* fall back to default destination */ }
  return {};
}

// Instant-link redirect: /?r=<encoded destination + optional geo rules>
(async function redirectInstant() {
  const encoded = new URLSearchParams(location.search).get("r");
  if (!encoded) return;
  try {
    const b64 = encoded.replaceAll("-", "+").replaceAll("_", "/");
    const data = JSON.parse(decodeURIComponent(escape(atob(b64))));
    if (!/^https?:\/\//i.test(data.u)) return;
    if (Array.isArray(data.g) && data.g.length) {
      const geo = await fetchVisitorGeo();
      location.replace(resolveGeoDestination(data.u, data.g, geo));
    } else location.replace(data.u);
  } catch { /* show the app instead */ }
})();

const STORAGE_KEY = "sniplink.links.v1";
const RESERVED = new Set(["index", "404", "links", "app", "styles", "api", "admin"]);

const $ = (id) => document.getElementById(id);
const form = $("shorten-form");
const errorBox = $("error");

function basePath() {
  // Works on user sites (you.github.io/) and project sites (you.github.io/repo/).
  let path = location.pathname;
  if (!path.endsWith("/")) path = path.slice(0, path.lastIndexOf("/") + 1);
  return location.origin + path;
}

function loadLinks() {
  try { return JSON.parse(localStorage.getItem(STORAGE_KEY)) || []; }
  catch { return []; }
}
function saveLinks(links) { localStorage.setItem(STORAGE_KEY, JSON.stringify(links)); }

function normaliseUrl(raw) {
  let value = raw.trim();
  if (!/^[a-z][a-z0-9+.-]*:/i.test(value)) value = "https://" + value;
  const url = new URL(value);
  if (!["http:", "https:"].includes(url.protocol)) {
    throw new Error("Only http and https links can be shortened.");
  }
  if (!url.hostname.includes(".")) throw new Error("That doesn't look like a complete web address.");
  return url.href;
}

function randomAlias(links) {
  const chars = "abcdefghjkmnpqrstuvwxyz23456789";
  const taken = new Set(links.map((l) => l.alias));
  for (;;) {
    let alias = "";
    const bytes = crypto.getRandomValues(new Uint8Array(6));
    for (const b of bytes) alias += chars[b % chars.length];
    if (!taken.has(alias)) return alias;
  }
}

function encodeInstant(url, alias, geoRedirects) {
  const payload = { u: url, a: alias };
  if (geoRedirects && geoRedirects.length) payload.g = geoRedirects;
  const json = JSON.stringify(payload);
  const b64 = btoa(unescape(encodeURIComponent(json)))
    .replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
  return `${basePath()}?r=${b64}`;
}

// links.json entry: plain string, or { url, geo: { "NG": …, "NG/Lagos": … } }
function publishedEntry(link) {
  if (!link.geoRedirects || !link.geoRedirects.length) return link.url;
  const geo = {};
  for (const rule of link.geoRedirects) {
    const key = rule.continent && !rule.country
      ? `continent:${rule.continent}`
      : [rule.country, rule.region, rule.city].filter(Boolean).join("/");
    geo[key] = rule.url;
  }
  return { url: link.url, geo };
}

function addGeoRuleRow(rule = {}) {
  const row = document.createElement("div");
  row.className = "geo-rule";
  const fields = [
    ["geo-country", "NG", rule.country || "", 2],
    ["geo-region", "Region (optional)", rule.region || "", 80],
    ["geo-city", "City (optional)", rule.city || "", 80],
    ["geo-url", "Destination URL for this geo", rule.url || "", 2000],
  ];
  for (const [cls, placeholder, value, max] of fields) {
    const input = document.createElement("input");
    input.className = cls;
    input.placeholder = placeholder;
    input.value = value;
    input.maxLength = max;
    input.autocomplete = "off";
    if (cls === "geo-country") input.style.textTransform = "uppercase";
    row.appendChild(input);
  }
  const remove = document.createElement("button");
  remove.type = "button";
  remove.textContent = "Remove";
  remove.addEventListener("click", () => row.remove());
  row.appendChild(remove);
  $("geo-rules").appendChild(row);
}

function collectGeoRules() {
  const rules = [];
  for (const row of document.querySelectorAll(".geo-rule")) {
    const country = row.querySelector(".geo-country").value.trim().toUpperCase();
    const region = row.querySelector(".geo-region").value.trim();
    const city = row.querySelector(".geo-city").value.trim();
    const rawUrl = row.querySelector(".geo-url").value.trim();
    if (!country && !region && !city && !rawUrl) continue;
    if (!/^[A-Z]{2}$/.test(country)) throw new Error("Each geo rule needs a 2-letter country code, e.g. NG, GH, US.");
    if (!rawUrl) throw new Error(`Geo rule for ${country} needs a destination URL.`);
    const rule = { country, url: normaliseUrl(rawUrl) };
    if (region) rule.region = region;
    if (city) rule.city = city;
    rules.push(rule);
  }
  return rules;
}

function showError(message) {
  errorBox.textContent = message;
  errorBox.hidden = !message;
}

async function copyText(text, button) {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    const ta = document.createElement("textarea");
    ta.value = text; document.body.appendChild(ta);
    ta.select(); document.execCommand("copy"); ta.remove();
  }
  if (button) {
    const original = button.textContent;
    button.textContent = "Copied ✓";
    setTimeout(() => { button.textContent = original; }, 1600);
  }
}

function renderHistory() {
  const query = $("search").value.trim().toLowerCase();
  const links = loadLinks().filter((l) =>
    !query || l.alias.toLowerCase().includes(query) || l.url.toLowerCase().includes(query));
  const list = $("history");
  list.innerHTML = "";
  $("empty").hidden = links.length > 0;

  for (const link of links) {
    const li = document.createElement("li");
    const meta = document.createElement("div");
    meta.className = "meta";
    const alias = document.createElement("div");
    alias.className = "alias";
    alias.textContent = "/" + link.alias;
    const dest = document.createElement("div");
    dest.className = "dest";
    dest.textContent = link.url;
    const when = document.createElement("div");
    when.className = "hint";
    when.textContent = new Date(link.createdAt).toLocaleString()
      + (link.geoRedirects && link.geoRedirects.length
        ? ` · 🌍 ${link.geoRedirects.length} geo rule${link.geoRedirects.length > 1 ? "s" : ""}: `
          + link.geoRedirects.map((r) => [r.country, r.region, r.city].filter(Boolean).join("/")).join(", ")
        : "");
    meta.append(alias, dest, when);

    const actions = document.createElement("div");
    actions.className = "item-actions";
    const copy = document.createElement("button");
    copy.type = "button"; copy.textContent = "Copy instant link";
    copy.addEventListener("click", () => copyText(encodeInstant(link.url, link.alias, link.geoRedirects), copy));
    const open = document.createElement("button");
    open.type = "button"; open.textContent = "Open";
    open.addEventListener("click", () => window.open(link.url, "_blank", "noopener"));
    const del = document.createElement("button");
    del.type = "button"; del.textContent = "Delete";
    del.addEventListener("click", () => {
      saveLinks(loadLinks().filter((l) => l.alias !== link.alias));
      renderHistory();
    });
    actions.append(copy, open, del);
    li.append(meta, actions);
    list.appendChild(li);
  }
}

form.addEventListener("submit", (event) => {
  event.preventDefault();
  showError("");
  let url, geoRedirects;
  try {
    url = normaliseUrl($("url").value);
    geoRedirects = collectGeoRules();
  } catch (e) { showError(e.message || "Please enter a valid URL."); return; }

  const links = loadLinks();
  let alias = $("alias").value.trim().toLowerCase();
  if (alias) {
    if (!/^[a-z0-9][a-z0-9_-]*$/.test(alias)) {
      showError("Alias can only use letters, numbers, hyphens and underscores.");
      return;
    }
    if (RESERVED.has(alias)) { showError("That alias is reserved. Pick another."); return; }
    const existing = links.find((l) => l.alias === alias);
    if (existing && existing.url !== url) {
      showError(`Alias “${alias}” is already used on this device for another link.`);
      return;
    }
    if (existing) existing.geoRedirects = geoRedirects;
    else links.unshift({ alias, url, geoRedirects, createdAt: Date.now() });
  } else {
    alias = randomAlias(links);
    links.unshift({ alias, url, geoRedirects, createdAt: Date.now() });
  }
  saveLinks(links);
  renderHistory();

  const instant = encodeInstant(url, alias, geoRedirects);
  const clean = basePath() + alias;
  for (const [id, href] of [["instant-link", instant], ["clean-link", clean]]) {
    const a = $(id); a.href = href; a.textContent = href;
  }
  $("snippet").value = JSON.stringify({ [alias]: publishedEntry({ url, geoRedirects }) }, null, 2)
    .slice(2, -2).trim();
  $("result").hidden = false;
  $("result").scrollIntoView({ behavior: "smooth", block: "nearest" });
});

document.querySelectorAll("[data-copy]").forEach((button) => {
  button.addEventListener("click", () => copyText($(button.dataset.copy).href, button));
});
$("copy-snippet").addEventListener("click", (e) => copyText($("snippet").value, e.currentTarget));

$("download-links").addEventListener("click", async () => {
  let published = {};
  try {
    const res = await fetch("links.json", { cache: "no-store" });
    if (res.ok) published = (await res.json()).links || {};
  } catch { /* first deploy: no links.json yet */ }
  for (const link of loadLinks()) published[link.alias] = publishedEntry(link);
  const blob = new Blob([JSON.stringify({ links: published }, null, 2) + "\n"],
    { type: "application/json" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = "links.json";
  a.click();
  URL.revokeObjectURL(a.href);
});

$("export").addEventListener("click", () => {
  const blob = new Blob([JSON.stringify(loadLinks(), null, 2)],
    { type: "application/json" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = "sniplink-backup.json";
  a.click();
  URL.revokeObjectURL(a.href);
});

$("import-file").addEventListener("change", async (event) => {
  const file = event.target.files[0];
  if (!file) return;
  try {
    const imported = JSON.parse(await file.text());
    if (!Array.isArray(imported)) throw new Error("bad file");
    const merged = new Map(loadLinks().map((l) => [l.alias, l]));
    for (const item of imported) {
      if (item && typeof item.alias === "string" && typeof item.url === "string") {
        merged.set(item.alias, { alias: item.alias, url: normaliseUrl(item.url),
          geoRedirects: Array.isArray(item.geoRedirects) ? item.geoRedirects : [],
          createdAt: item.createdAt || Date.now() });
      }
    }
    saveLinks([...merged.values()].sort((a, b) => b.createdAt - a.createdAt));
    renderHistory();
  } catch { showError("That import file could not be read."); }
  event.target.value = "";
});

$("add-geo-rule").addEventListener("click", () => addGeoRuleRow());
$("search").addEventListener("input", renderHistory);
$("alias-prefix").textContent = basePath().replace(/^https?:\/\//, "");
renderHistory();
