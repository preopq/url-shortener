"use strict";
const assert = require("node:assert");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

process.env.DB_FILE = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "sniplink-")), "db.json");
const server = require("../server.js");

(async () => {
  await new Promise((r) => server.listen(0, r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const home = await fetch(base + "/");
    assert.equal(home.status, 200);
    assert.match(await home.text(), /SnipLink/);

    const created = await fetch(base + "/api/shorten", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url: "example.com/a/long/page?x=1", alias: "demo" }),
    });
    assert.equal(created.status, 201);
    const body = await created.json();
    assert.equal(body.shortUrl, base + "/demo");

    const redirect = await fetch(base + "/demo?utm_source=instagram&utm_campaign=launch", {
      redirect: "manual",
      headers: {
        Referer: "https://www.instagram.com/p/abc/",
        "CF-IPCountry": "NG",
        "CF-Region": "Lagos",
        "CF-IPCity": "Ikeja",
        "User-Agent": "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Safari/604.1",
        "Accept-Language": "en-NG,en;q=0.9",
      },
    });
    assert.equal(redirect.status, 302);
    assert.equal(redirect.headers.get("location"), "https://example.com/a/long/page?x=1");

    const conflict = await fetch(base + "/api/shorten", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url: "https://other.example.org/", alias: "demo" }),
    });
    assert.equal(conflict.status, 409);

    const bad = await fetch(base + "/api/shorten", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url: "javascript:alert(1)" }),
    });
    assert.equal(bad.status, 400);

    const list = await (await fetch(base + "/api/links")).json();
    assert.equal(list.links.demo.clicks, 1);

    const stats = await (await fetch(base + "/api/stats/demo")).json();
    assert.equal(stats.clicks, 1);
    assert.equal(stats.uniqueVisitors, 1);
    assert.deepEqual(stats.byCountry[0], { value: "NG", clicks: 1 });
    assert.deepEqual(stats.byCity[0], { value: "Ikeja", clicks: 1 });
    assert.deepEqual(stats.byReferrer[0], { value: "www.instagram.com", clicks: 1 });
    assert.deepEqual(stats.byUtmSource[0], { value: "instagram", clicks: 1 });
    assert.deepEqual(stats.byDevice[0], { value: "Mobile", clicks: 1 });
    assert.equal(stats.recentClicks[0].referrer, "https://www.instagram.com/p/abc/");
    assert.ok(!JSON.stringify(stats).includes("127.0.0.1"), "raw IP must not be stored");

    // Geo redirects: NG → Nigeria page, Lagos → Lagos page, Africa → Africa page, else global
    const geoCreated = await fetch(base + "/api/shorten", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        url: "https://example.com/global",
        alias: "promo",
        geoRedirects: {
          "NG": "https://example.com/nigeria",
          "NG/Lagos": "https://example.com/lagos",
          "NG/Lagos/Ikeja": "https://example.com/ikeja",
          "GH": "https://example.com/ghana",
          "continent:AF": "https://example.com/africa",
        },
      }),
    });
    assert.equal(geoCreated.status, 201);

    const geoCases = [
      [{ "CF-IPCountry": "NG", "CF-Region": "Lagos", "CF-IPCity": "Ikeja", "CF-IPContinent": "AF" },
        "https://example.com/ikeja"],
      [{ "CF-IPCountry": "NG", "CF-Region": "Lagos", "CF-IPCity": "Lekki", "CF-IPContinent": "AF" },
        "https://example.com/lagos"],
      [{ "CF-IPCountry": "NG", "CF-Region": "Abuja", "CF-IPContinent": "AF" },
        "https://example.com/nigeria"],
      [{ "CF-IPCountry": "GH", "CF-IPContinent": "AF" }, "https://example.com/ghana"],
      [{ "CF-IPCountry": "KE", "CF-IPContinent": "AF" }, "https://example.com/africa"],
      [{ "CF-IPCountry": "US", "CF-IPContinent": "NA" }, "https://example.com/global"],
      [{}, "https://example.com/global"],
    ];
    for (const [headers, expected] of geoCases) {
      const res = await fetch(base + "/promo", { redirect: "manual", headers });
      assert.equal(res.status, 302);
      assert.equal(res.headers.get("location"), expected,
        `geo ${JSON.stringify(headers)} should go to ${expected}`);
    }

    const promoStats = await (await fetch(base + "/api/stats/promo")).json();
    assert.equal(promoStats.geoRedirects.length, 5);
    assert.ok(promoStats.byDestination.some((d) => d.value === "https://example.com/lagos"));
    assert.ok(promoStats.byMatchedRule.some((d) => d.value === "NG/Lagos/Ikeja"));

    const badGeo = await fetch(base + "/api/shorten", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url: "https://example.com/", alias: "badgeo",
        geoRedirects: [{ country: "Nigeria", url: "https://example.com/ng" }] }),
    });
    assert.equal(badGeo.status, 400);

    const missing = await fetch(base + "/nope-not-real");
    assert.equal(missing.status, 404);

    console.log("All smoke tests passed ✓");
  } finally {
    server.close();
  }
})().catch((err) => { console.error(err); process.exit(1); });
