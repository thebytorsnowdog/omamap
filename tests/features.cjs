"use strict";
/* Browser tests for dataset styling (colour by field, legend) and the
   attribute table. Usage: node tests/features.cjs */
const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const assert = require("node:assert/strict");
const { chromium } = require("playwright-core");

const CORE = path.join(__dirname, "..", "core");
const OUT = path.join(__dirname, "output");
const TYPES = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css" };
const THEME = { mode: "dark", colors: {
  background: "#1a1b26", dark_background: "#16161e", darker_background: "#101014", lighter_background: "#24283b",
  foreground: "#c0caf5", dark_foreground: "#a9b1d6", muted: "#565f89", accent: "#ff9e64", selection: "#33467c",
  red: "#f7768e", green: "#9ece6a", yellow: "#e0af68", blue: "#7aa2f7", cyan: "#7dcfff", magenta: "#bb9af7", orange: "#ff9e64", brown: "#c0a36e" } };

function fixtures(dir) {
  fs.mkdirSync(dir, { recursive: true });
  let seed = 7;
  const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  const statuses = ["In service", "In service", "In service", "Out of service", "Planned"];
  const assets = [];
  for (let i = 0; i < 300; i++) {
    assets.push({ type: "Feature", geometry: { type: "Point", coordinates: [-4.3 + rnd() * 1.2, 55.8 + rnd() * 0.3] },
      properties: { asset_id: "A-" + String(i).padStart(4, "0"), status: statuses[i % 5], compliant: i % 4 ? "Yes" : "No",
        condition_grade: 1 + (i % 5), risk_score: Math.round(rnd() * 1000) / 10, owner: i % 7 ? "Team " + (i % 3) : null } });
  }
  const sites = [];
  for (let i = 0; i < 12; i++) {
    const x = -4.2 + i * 0.08, y = 55.9;
    sites.push({ type: "Feature", properties: { name: "Site " + i, kind: i % 2 ? "Reservoir" : "Works" },
      geometry: { type: "Polygon", coordinates: [[[x, y], [x + 0.03, y], [x + 0.03, y + 0.02], [x, y + 0.02], [x, y]]] } });
  }
  fs.writeFileSync(path.join(dir, "assets.geojson"), JSON.stringify({ type: "FeatureCollection", features: assets }));
  fs.writeFileSync(path.join(dir, "sites.geojson"), JSON.stringify({ type: "FeatureCollection", features: sites }));
  return [path.join(dir, "assets.geojson"), path.join(dir, "sites.geojson")];
}

(async () => {
  const server = http.createServer((req, res) => {
    const file = path.join(CORE, decodeURIComponent(new URL(req.url, "http://x").pathname));
    if (!file.startsWith(CORE) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) { res.writeHead(404); return res.end(); }
    res.writeHead(200, { "Content-Type": TYPES[path.extname(file)] || "application/octet-stream" });
    fs.createReadStream(file).pipe(res);
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM || "/usr/bin/chromium" });
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("console", (m) => { if (m.type() === "error") errors.push(m.text()); });
  await page.route(/^https:\/\//, (r) => r.fulfill({ status: 204 }));
  await page.goto("http://127.0.0.1:" + server.address().port + "/index.html");
  await page.waitForFunction(() => window.OmaMap);
  await page.evaluate((t) => OmaMap.applyTheme(t), THEME);

  const results = [];
  const check = async (name, fn) => {
    try { await fn(); results.push("✔ " + name); }
    catch (e) { results.push("✖ " + name + "\n    " + e.message.split("\n").filter(Boolean).slice(0, 14).join(" ")); process.exitCode = 1; }
  };
  const leafStyle = (dsName, index) => page.evaluate(([n, i]) => {
    const ds = STATE.datasets.find((d) => d.name === n);
    const o = ds.layers[i].options;
    return { fillColor: o.fillColor, color: o.color, fillOpacity: o.fillOpacity, weight: o.weight, radius: o.radius };
  }, [dsName, index]);
  const settle = () => page.evaluate(async () => {
    await restyleIdle();
    await Table.pending;
    // Both renderers and the virtual table schedule their paint in a frame.
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
  });
  const setView = async (lat, lng, zoom) => {
    await page.waitForFunction(() => !STATE.map._animatingZoom);
    await page.evaluate(([la, ln, z]) => new Promise((resolve) => {
      STATE.map.once("moveend", () => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      STATE.map.setView([la, ln], z, { animate: false });
    }), [lat, lng, zoom]);
  };

  await page.setInputFiles("#file-input", fixtures(path.join(OUT, "fixtures-features")));
  await page.waitForFunction(() => STATE.datasets.length === 2 && document.getElementById("loading").hidden);

  await check("polygons default to a visible fill and outline", async () => {
    const s = await leafStyle("sites", 0);
    assert.equal(s.fillOpacity, 0.35);
    assert.equal(s.weight, 2);
  });

  await check("style editor opens and sliders restyle the dataset", async () => {
    await page.locator('button[aria-label="Style sites"]').click();
    assert.equal(await page.locator(".style-editor").count(), 1);
    await page.locator(".style-editor .st-row", { hasText: "Opacity" }).locator("input[type=range]").fill("0.7");
    await page.locator(".style-editor .st-row", { hasText: "Outline width" }).locator("input[type=range]").fill("4");
    await settle();
    const s = await leafStyle("sites", 3);
    assert.equal(s.fillOpacity, 0.7);
    assert.equal(s.weight, 4);
  });

  await check("a fast slider drag coalesces restyles and ends on the last value", async () => {
    const r = await page.evaluate(async () => {
      const ds = STATE.datasets.find((d) => d.name === "sites");
      const real = window.applyDatasetStyle;
      let calls = 0;
      window.applyDatasetStyle = function (d) { calls++; return real(d); };
      try {
        const slider = Array.from(document.querySelectorAll(".style-editor input[type=range]")).find((x) => x.max === "8");
        for (let i = 0; i < 12; i++) { slider.value = String(1 + i * 0.5); slider.dispatchEvent(new Event("input")); }
        await restyleIdle();
      } finally { window.applyDatasetStyle = real; }
      return { calls, weight: ds.layers[0].options.weight };
    });
    assert.ok(r.calls >= 1 && r.calls <= 2, "restyles: " + r.calls);
    assert.equal(r.weight, 6.5);
  });

  await check("outline option uses the theme's text colour", async () => {
    await page.locator(".style-editor .st-row", { hasText: "Outline" }).locator("select").selectOption("fg");
    await settle();
    assert.equal((await leafStyle("sites", 0)).color, "#c0caf5");
  });

  await check("a palette swatch changes the dataset colour", async () => {
    await page.locator(".style-editor .st-swatch").nth(2).click();
    await settle();
    const chosen = await page.evaluate(() => STATE.palette[2]);
    assert.equal((await leafStyle("sites", 0)).fillColor, chosen);
  });

  await check("colour by a status field uses the theme's green / yellow / red", async () => {
    await page.locator('button[aria-label="Close style for sites"]').click();
    await page.locator('button[aria-label="Style assets"]').click();
    await page.locator(".style-editor .st-row", { hasText: "Colour by" }).locator("select").selectOption("status");
    await settle();
    assert.equal((await leafStyle("assets", 0)).fillColor, "#9ece6a");   // In service
    assert.equal((await leafStyle("assets", 3)).fillColor, "#f7768e");   // Out of service
    assert.equal((await leafStyle("assets", 4)).fillColor, "#e0af68");   // Planned
    const legend = await page.locator("#legend .lg-row").allTextContents();
    assert.deepEqual(legend, ["In service180", "Planned60", "Out of service60"]);
  });

  await check("Yes/No fields are green and red", async () => {
    await page.locator(".style-editor .st-row", { hasText: "Colour by" }).locator("select").selectOption("compliant");
    await settle();
    assert.equal((await leafStyle("assets", 1)).fillColor, "#9ece6a");
    assert.equal((await leafStyle("assets", 0)).fillColor, "#f7768e");
  });

  await check("numeric grades read as an ordered ramp that can be reversed", async () => {
    await page.locator(".style-editor .st-row", { hasText: "Colour by" }).locator("select").selectOption("condition_grade");
    await settle();
    const g1 = (await leafStyle("assets", 0)).fillColor, g5 = (await leafStyle("assets", 4)).fillColor;
    assert.equal(g1, "#7aa2f7");   // ramp starts at theme blue
    assert.equal(g5, "#f7768e");   // and ends at theme red
    await page.locator(".style-editor .st-row", { hasText: "Reverse ramp" }).locator("input").check();
    await settle();
    assert.equal((await leafStyle("assets", 0)).fillColor, "#f7768e");
    const labels = await page.locator("#legend .lg-label").allTextContents();
    assert.deepEqual(labels, ["1", "2", "3", "4", "5"]);
  });

  await check("continuous numbers use ranges whose counts add up", async () => {
    await page.locator(".style-editor .st-row", { hasText: "Colour by" }).locator("select").selectOption("risk_score");
    await settle();
    assert.equal(await page.locator(".style-editor .st-row", { hasText: "Method" }).locator("select").inputValue(), "ranges");
    const counts = (await page.locator("#legend .lg-count").allTextContents()).map(Number);
    assert.ok(counts.length >= 3 && counts.length <= 5, "ranges: " + counts);
    assert.equal(counts.reduce((a, b) => a + b, 0), 300);
  });

  await check("missing values are counted and shown muted", async () => {
    await page.locator(".style-editor .st-row", { hasText: "Colour by" }).locator("select").selectOption("owner");
    await settle();
    const missing = await page.locator("#legend .lg-row.muted").textContent();
    assert.match(missing, /Missing/);
    assert.equal((await leafStyle("assets", 0)).fillColor, "#565f89");   // owner null at i=0
  });

  await check("switching theme recolours classified data", async () => {
    await page.locator(".style-editor .st-row", { hasText: "Colour by" }).locator("select").selectOption("compliant");
    const t2 = JSON.parse(JSON.stringify(THEME)); t2.colors.green = "#00ff00";
    await page.evaluate((t) => OmaMap.applyTheme(t), t2);
    await settle();
    assert.equal((await leafStyle("assets", 1)).fillColor, "#00ff00");
    await page.evaluate((t) => OmaMap.applyTheme(t), THEME);
  });

  await page.screenshot({ path: path.join(OUT, "features-style.png") });

  await check("L collapses and expands the legend", async () => {
    await page.locator("#map").click({ position: { x: 5, y: 300 } });
    await page.keyboard.press("l");
    assert.equal(await page.locator("#legend .lg-row").count(), 0);
    await page.keyboard.press("l");
    assert.ok(await page.locator("#legend .lg-row").count() > 0);
  });

  await check("T opens the table with every row, drawn virtually", async () => {
    await page.keyboard.press("Escape");
    await page.keyboard.press("t");
    await page.waitForSelector("#table-panel:not([hidden])");
    assert.equal(await page.locator("#tp-count").textContent(), "12 rows");     // topmost dataset first
    await page.selectOption("#tp-dataset", { label: "assets (300)" });
    assert.equal(await page.locator("#tp-count").textContent(), "300 rows");
    await settle();
    const drawn = await page.locator(".tp-row").count();
    assert.ok(drawn > 10 && drawn < 300, "drawn rows: " + drawn);
    const headers = await page.locator(".tp-hcell").allTextContents();
    assert.deepEqual(headers, ["#", "asset_id", "status", "compliant", "condition_grade", "risk_score", "owner"]);
  });

  await check("search narrows rows", async () => {
    await page.fill("#tp-search", "out of service");
    await page.waitForFunction(() => document.getElementById("tp-count").textContent.startsWith("60 of"));
    await page.fill("#tp-search", "");
    await page.waitForFunction(() => document.getElementById("tp-count").textContent === "300 rows");
  });

  await check("sorting a numeric column orders numerically, then descending", async () => {
    await page.locator(".tp-hcell", { hasText: "risk_score" }).click();
    await settle();
    const first = Number(await page.locator(".tp-row").first().locator(".tp-cell").nth(5).textContent());
    const min = await page.evaluate(() => Math.min(...STATE.datasets.find((d) => d.name === "assets").features.map((f) => f.properties.risk_score)));
    assert.equal(first, min);
    await page.locator(".tp-hcell", { hasText: "risk_score" }).click();
    await settle();
    const top = Number(await page.locator(".tp-row").first().locator(".tp-cell").nth(5).textContent());
    const max = await page.evaluate(() => Math.max(...STATE.datasets.find((d) => d.name === "assets").features.map((f) => f.properties.risk_score)));
    assert.equal(top, max);
  });

  await check("clicking a row selects the feature and brings it into view", async () => {
    const row = page.locator(".tp-row").nth(2);
    const id = await row.locator(".tp-cell").nth(1).textContent();
    await row.click();
    await page.waitForFunction(() => !STATE.map._animatingZoom);
    assert.equal(await page.locator("#inspector").isHidden(), false);
    const shown = await page.locator("#insp-attrs tr", { hasText: "asset_id" }).textContent();
    assert.ok(shown.includes(id), shown + " vs " + id);
    const inView = await page.evaluate(() => { const h = currentHit(); return STATE.map.getBounds().contains(h.layer.getLatLng()); });
    assert.equal(inView, true);
    assert.equal(await page.locator(".tp-row.selected").count(), 1);
  });

  await check("arrow keys step through rows and follow on the map", async () => {
    const before = await page.evaluate(() => currentHit().layer._omaIndex);
    await page.locator("#tp-scroll").focus();
    await page.keyboard.press("ArrowDown");
    const after = await page.evaluate(() => currentHit().layer._omaIndex);
    assert.notEqual(after, before);
    // Table selection is painted on the next animation frame.
    await page.waitForFunction((expected) =>
      document.querySelector(".tp-row.selected .tp-num")?.textContent === String(expected + 1), after);
    assert.equal(await page.locator(".tp-row.selected .tp-num").textContent(), String(after + 1));
  });

  await check("selecting on the map switches the table and highlights the row", async () => {
    await setView(55.91, -4.185, 14);
    const pt = await page.evaluate(() => {
      const p = STATE.map.latLngToContainerPoint([55.91, -4.185]);
      const r = document.getElementById("map").getBoundingClientRect();
      return { x: r.left + p.x, y: r.top + p.y };
    });
    await page.mouse.click(pt.x, pt.y);
    // The click switches the table to "sites" and redraws it asynchronously;
    // wait for the redraw so we don't read the stale assets row selected by
    // the previous arrow-key test.
    await page.waitForFunction(() => {
      const c = document.querySelectorAll(".tp-row.selected .tp-cell");
      return c.length > 1 && c[1].textContent === "Site 0";
    }, null, { timeout: 5000 });
    assert.match(await page.locator("#tp-dataset option:checked").textContent(), /^sites/);
    assert.equal(await page.locator(".tp-row.selected").count(), 1);
    assert.equal(await page.locator(".tp-row.selected .tp-cell").nth(1).textContent(), "Site 0");
  });

  await check("in view only filters rows to the visible map", async () => {
    await page.check("#tp-inview");
    await page.waitForFunction(() => /of 12 rows/.test(document.getElementById("tp-count").textContent));
    await page.uncheck("#tp-inview");
    await page.waitForFunction(() => document.getElementById("tp-count").textContent === "12 rows");
  });

  await page.screenshot({ path: path.join(OUT, "features-table.png") });

  await check("removing the table's dataset moves the table to another", async () => {
    await page.locator('button[aria-label="Remove sites"]').click();
    assert.match(await page.locator("#tp-dataset option:checked").textContent(), /^assets/);
    await page.keyboard.press("t");
    assert.equal(await page.locator("#table-panel").isHidden(), true);
  });

  await check("a saved profile restores data, styles, visibility, warnings and view", async () => {
    await page.evaluate(() => clearAll());
    await page.setInputFiles("#file-input", [path.join(OUT, "fixtures-features", "assets.geojson"), path.join(OUT, "fixtures-features", "sites.geojson")]);
    await page.waitForFunction(() => STATE.datasets.length === 2 && document.getElementById("loading").hidden);
    const before = await page.evaluate(() => {
      const assets = STATE.datasets.find((d) => d.name === "assets"), sites = STATE.datasets.find((d) => d.name === "sites");
      setColourBy(assets, "condition_grade", "categories", true);
      applyDatasetStyle(assets);
      sites.style.colour = "#123456"; sites.style.outline = "fg"; sites.style.fillOpacity = 0.6;
      applyDatasetStyle(sites);
      toggleVisible(sites.id);
      sites.warnings = ["No .prj file: coordinates were assumed to be WGS84."];
      setBasemap("topo", true);
      return { order: STATE.datasets.map((d) => d.name), colours: assets.layers.slice(0, 5).map((l) => l.options.fillColor) };
    });
    await setView(55.95, -3.9, 12);
    const [download] = await Promise.all([page.waitForEvent("download"), page.keyboard.press("Control+s")]);
    assert.match(download.suggestedFilename(), /^OmaMap \d{4}-\d{2}-\d{2} \d{4}\.omamap$/);
    const saved = path.join(OUT, "roundtrip.omamap");
    await download.saveAs(saved);

    await page.evaluate(() => { clearAll(); setBasemap("streets", true); STATE.map.setView([50, 0], 5, { animate: false }); });
    await page.setInputFiles("#file-input", saved);
    await page.waitForFunction(() => STATE.datasets.length === 2 && document.getElementById("loading").hidden);
    const after = await page.evaluate(() => {
      const assets = STATE.datasets.find((d) => d.name === "assets"), sites = STATE.datasets.find((d) => d.name === "sites");
      const c = STATE.map.getCenter();
      return {
        order: STATE.datasets.map((d) => d.name), colours: assets.layers.slice(0, 5).map((l) => l.options.fillColor),
        byField: { field: assets.style.byField.field, mode: assets.style.byField.mode, reverse: assets.style.byField.reverse },
        sites: { visible: sites.visible, colour: sites.style.colour, outline: sites.style.outline, fillOpacity: sites.style.fillOpacity },
        warnings: sites.warnings, warnRows: Array.from(document.querySelectorAll(".layer-warn")).map((w) => w.textContent),
        view: [Math.round(c.lat * 100) / 100, Math.round(c.lng * 100) / 100, STATE.map.getZoom()], basemap: STATE.basemapId
      };
    });
    assert.deepEqual(after.order, before.order);
    assert.deepEqual(after.colours, before.colours);
    assert.deepEqual(after.byField, { field: "condition_grade", mode: "categories", reverse: true });
    assert.deepEqual(after.sites, { visible: false, colour: "#123456", outline: "fg", fillOpacity: 0.6 });
    assert.deepEqual(after.warnings, ["No .prj file: coordinates were assumed to be WGS84."]);
    assert.deepEqual(after.warnRows, ["⚠ No .prj file: coordinates were assumed to be WGS84."]);
    assert.deepEqual(after.view, [55.95, -3.9, 12]);
    assert.equal(after.basemap, "streets");
  });

  await check("opening a profile over open datasets asks first", async () => {
    const dialog = page.waitForEvent("dialog").then(async (d) => {
      const message = d.message();
      await d.dismiss();
      return message;
    });
    await page.setInputFiles("#file-input", path.join(OUT, "roundtrip.omamap"));
    const asked = await dialog;
    await page.evaluate(() => loadQueue);
    assert.match(asked, /replaces the 2 datasets/);
    assert.equal(await page.evaluate(() => STATE.datasets.length), 2);
  });

  /* ------------------------------ Reliability ------------------------------ */
  const makeFile = (name, n) => page.evaluateHandle(([name, n]) => {
    const f = []; for (let i = 0; i < n; i++) f.push({ type: "Feature", properties: { i: i }, geometry: { type: "Point", coordinates: [-3 + (i % 100) * 0.001, 56 + Math.floor(i / 100) * 0.001] } });
    return new File([JSON.stringify({ type: "FeatureCollection", features: f })], name);
  }, [name, n]);

  await check("drops made while a load is running are queued, not interleaved", async () => {
    await page.evaluate(() => clearAll());
    const a = await makeFile("first.geojson", 50000), b = await makeFile("second.geojson", 10);
    const order = await page.evaluate(async ([a, b]) => {
      await Promise.all([handleFiles([a]), handleFiles([b])]);
      return { seen: STATE.datasets.map(d => d.name), spinnerHidden: document.getElementById("loading").hidden };
    }, [a, b]);
    assert.deepEqual(order.seen, ["first", "second"]);
    assert.equal(order.spinnerHidden, true);
  });

  await check("a worker crash fails only the in-flight file, and loading keeps working", async () => {
    await page.evaluate(() => clearAll());
    const big = await makeFile("crashy.geojson", 200000), ok = await makeFile("after.geojson", 5);
    const result = await page.evaluate(async ([big, ok]) => {
      // Crash the worker the moment it receives the file: what a worker
      // crash (e.g. out of memory) delivers is an error event.
      const crashed = Parser.worker;
      const run = Parser.run;
      Parser.run = function (message, transfer) {
        Parser.run = run;
        const pending = run.call(Parser, message, transfer);
        crashed.onerror({ preventDefault: function () {} });
        return pending;
      };
      await handleFiles([big]);
      await handleFiles([ok]);
      return { names: STATE.datasets.map((d) => d.name), fresh: !!Parser.worker && Parser.worker !== crashed, spinnerHidden: document.getElementById("loading").hidden,
        toasts: Array.from(document.querySelectorAll(".toast.err")).map((t) => t.textContent) };
    }, [big, ok]);
    assert.deepEqual(result.names, ["after"]);
    assert.equal(result.fresh, true);
    assert.equal(result.spinnerHidden, true);
    assert.ok(result.toasts.some((t) => /crashy/.test(t) && /stopped unexpectedly/.test(t)), JSON.stringify(result.toasts));
  });

  await check("Cancel stops a slow load and the next load works", async () => {
    await page.evaluate(() => { clearAll(); document.querySelectorAll(".toast").forEach((t) => t.remove()); });
    const big = await makeFile("slow.geojson", 20), next = await makeFile("next.geojson", 3);
    await page.evaluate(() => {
      // Hold delivery to the worker so the Cancel click always sees an
      // in-flight parse job, even on a machine that parses very quickly.
      const worker = Parser.worker, postMessage = worker.postMessage;
      window.__heldParse = false;
      worker.postMessage = function () {
        worker.postMessage = postMessage;
        window.__heldParse = true;
      };
    });
    const loading = page.evaluate((big) => handleFiles([big]), big);
    await page.waitForFunction(() => window.__heldParse && Parser.jobs.size === 1 && !document.getElementById("loading").hidden);
    await page.click("#loading-cancel");
    await loading;
    assert.equal(await page.locator("#loading").isHidden(), true);
    assert.match(await page.locator(".toast.warn").first().textContent(), /cancelled/i);
    await page.evaluate((f) => handleFiles([f]), next);
    assert.deepEqual(await page.evaluate(() => STATE.datasets.map((d) => d.name)), ["next"]);
  });

  await check("cancelling a profile restore leaves the open workspace untouched", async () => {
    const r = await page.evaluate(async () => {
      clearAll();
      const pts = (n, x) => ({ type: "FeatureCollection", features: Array.from({ length: n }, (_, i) => ({ type: "Feature", geometry: { type: "Point", coordinates: [x + (i % 300) * 0.001, 55 + Math.floor(i / 300) * 0.001] }, properties: { id: i } })) });
      addDataset({ name: "keep A", geojson: pts(10, -4) });
      addDataset({ name: "keep B", geojson: pts(10, -3) });
      STATE.map.stop(); STATE.map.setView([55, -3.5], 8, { animate: false });
      const before = STATE.map.getCenter();
      const profile = { omamap: "profile", version: 1, view: { lat: 10, lng: 10, zoom: 5 }, basemap: "none",
        datasets: [{ name: "p1", geojson: pts(60000, 1) }, { name: "p2", geojson: pts(60000, 2) }, { name: "p3", geojson: pts(60000, 3) }] };
      const parsed = await OmaParse.parseBytes("w.omamap", new TextEncoder().encode(JSON.stringify(profile)).buffer);
      cancelledLoad = false;
      const prepare = window.prepareDataset;
      let error = null, boundary = null;
      window.prepareDataset = function* (saved, staged) {
        const job = prepare(saved, staged);
        try {
          if (saved.name === "p2") {
            const step = job.next();
            boundary = { staged: staged.length, inProgress: !step.done };
            cancelledLoad = true;
            yield step.value;
          }
          return yield* job;
        } finally { job.return(); }
      };
      try { await restoreProfile(parsed); }
      catch (e) { error = e instanceof LoadCancelled ? "cancelled" : e.message; }
      finally { window.prepareDataset = prepare; cancelledLoad = false; }
      const kept = STATE.datasets.map((d) => d.name);
      const onMap = STATE.datasets.every((d) => STATE.map.hasLayer(d.layer));
      const pointLayers = Object.values(STATE.map._layers).filter((l) => l instanceof FastPoints).length;
      const after = STATE.map.getCenter();
      // A complete restore still works afterwards.
      await restoreProfile(parsed);
      return { error, boundary, kept, onMap, pointLayers, moved: before.distanceTo(after) > 1, restored: STATE.datasets.map((d) => d.name) };
    });
    assert.equal(r.error, "cancelled");
    assert.deepEqual(r.boundary, { staged: 1, inProgress: true }, "cancel part-way through the second staged dataset");
    assert.deepEqual(r.kept, ["keep A", "keep B"]);
    assert.equal(r.onMap, true);
    assert.equal(r.pointLayers, 2, "no half-restored layers remain on the map");
    assert.equal(r.moved, false, "the saved view was not applied");
    assert.deepEqual(r.restored, ["p1", "p2", "p3"]);
  });

  await check("KML and GPX inside a ZIP, and KMZ files, open as datasets", async () => {
    const fflate = require(path.join(CORE, "vendor/fflate.js"));
    const kml = '<?xml version="1.0"?><kml xmlns="http://www.opengis.net/kml/2.2"><Placemark><name>Pier</name><Point><coordinates>-3.2,55.9</coordinates></Point></Placemark><Placemark><LineString><coordinates>-3.2,55.9 -3.1,55.95</coordinates></LineString></Placemark></kml>';
    const gpx = '<?xml version="1.0"?><gpx version="1.1" creator="t"><wpt lat="55.9" lon="-3.3"><name>Start</name></wpt></gpx>';
    const dir = path.join(OUT, "fixtures-xml-zip"); fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "bundle.zip"), fflate.zipSync({ "doc.kml": fflate.strToU8(kml), "walk.gpx": fflate.strToU8(gpx) }));
    fs.writeFileSync(path.join(dir, "trip.kmz"), fflate.zipSync({ "doc.kml": fflate.strToU8(kml), "files/icon.png": new Uint8Array([1, 2, 3]) }));
    await page.evaluate(() => { clearAll(); document.querySelectorAll(".toast").forEach((t) => t.remove()); });
    await page.setInputFiles("#file-input", [path.join(dir, "bundle.zip"), path.join(dir, "trip.kmz")]);
    await page.waitForFunction(() => STATE.datasets.length === 3 && document.getElementById("loading").hidden);
    const r = await page.evaluate(() => ({ sets: STATE.datasets.map((d) => d.name + ":" + d.featureCount).sort(), errors: document.querySelectorAll(".toast.err").length }));
    assert.deepEqual(r.sets, ["bundle / doc:2", "bundle / walk:1", "trip:2"]);
    assert.equal(r.errors, 0);
  });

  await check("without a worker, large KML converts in slices and Cancel closes the iterator", async () => {
    await page.evaluate(() => { clearAll(); document.querySelectorAll(".toast").forEach((t) => t.remove()); });
    const r = await page.evaluate(async () => {
      let kml = '<?xml version="1.0"?><kml xmlns="http://www.opengis.net/kml/2.2"><Document>';
      for (let i = 0; i < 40000; i++) kml += "<Placemark><name>P" + i + "</name><Point><coordinates>" + (-4 + (i % 200) * 0.01) + "," + (55 + Math.floor(i / 200) * 0.005) + "</coordinates></Point></Placemark>";
      kml += "</Document></kml>";
      const WorkerClass = window.Worker, run = runSliced;
      Parser.worker.terminate();
      Parser.worker = null;
      window.Worker = class { constructor() { throw new Error("Workers unavailable"); } };
      let slices = 0, closed = false;
      runSliced = function (job) {
        return run((function* () {
          try {
            let step;
            while (!(step = job.next()).done) {
              // Cancel at a real conversion boundary, after parsing has begun.
              if (++slices === 3) document.getElementById("loading-cancel").click();
              yield step.value;
            }
            return step.value;
          } finally { job.return(); closed = true; }
        })());
      };
      try { await handleFiles([new File([kml], "big.kml")]); }
      finally {
        runSliced = run;
        window.Worker = WorkerClass;
        Parser.failed = false;
        Parser.start();
      }
      return { slices, closed, datasets: STATE.datasets.length, warn: Array.from(document.querySelectorAll(".toast.warn")).map((t) => t.textContent).join(" ") };
    });
    assert.equal(r.datasets, 0);
    assert.match(r.warn, /cancelled/i);
    assert.equal(r.slices, 3, "conversion stops at the next slice after Cancel");
    assert.equal(r.closed, true, "the cancelled conversion iterator is closed");
  });

  await check("a wide table draws only the rows and columns in view, and keeps rows while scrolling", async () => {
    const r = await page.evaluate(async () => {
      clearAll();
      const features = Array.from({ length: 3000 }, (_, i) => { const p = {}; for (let c = 0; c < 300; c++) p["c" + c] = i + "/" + c; return { type: "Feature", geometry: { type: "Point", coordinates: [0, 0] }, properties: p }; });
      const ds = addDataset({ name: "wide", geojson: { type: "FeatureCollection", features } });
      Table.open(ds); await Table.pending; Table.draw();
      const scroll = document.getElementById("tp-scroll"), body = document.getElementById("tp-body");
      const cellsPerRow = body.firstElementChild.children.length;
      const keep = body.children[15];
      scroll.scrollTop += 26 * 3; Table.draw();
      const kept = keep.isConnected;
      const tops = Array.from(body.children).map((row) => parseInt(row.style.top, 10));
      const ordered = tops.every((t, i) => !i || t > tops[i - 1]);
      // Scroll right to column 250 and read the cell under its header.
      const head = document.getElementById("tp-header").children[251];
      scroll.scrollLeft = head.offsetLeft; Table.draw();
      const row = body.querySelector(".tp-row");
      const cell = row.children[1 + 250 - Table.drawn.c0];
      const cellBox = cell.getBoundingClientRect(), headBox = head.getBoundingClientRect();
      const width = body.offsetWidth >= document.getElementById("tp-header").scrollWidth - 1;
      Table.close(); removeDataset(ds.id);
      return { cellsPerRow, kept, ordered, text: cell.textContent, index: row.dataset.index, aligned: Math.abs(cellBox.left - headBox.left) < 1, width };
    });
    assert.ok(r.cellsPerRow < 60, "only visible columns are drawn (" + r.cellsPerRow + ")");
    assert.equal(r.kept, true, "rows still in view are reused");
    assert.equal(r.ordered, true, "document order follows the rows on screen");
    assert.equal(r.text, r.index + "/250");
    assert.equal(r.aligned, true, "cells line up with their header");
    assert.equal(r.width, true);
  });

  // Draw a row of points with each renderer and check the pixels land where
  // Leaflet says the points are.
  for (const renderer of ["webgl", "2d"]) {
    await check("point renderer (" + renderer + ") draws points where they are", async () => {
      const result = await page.evaluate(async (mode) => {
        FastPoints.disableWebGL = mode === "2d";
        FastPoints.glMinPoints = 1;   // exercise WebGL even for a small layer
        clearAll();
        const feats = [];
        for (let i = 0; i < 20; i++) feats.push({ type: "Feature", properties: { i: i }, geometry: { type: "Point", coordinates: [-3 + i * 0.02, 56] } });
        const ds = addDataset({ name: "px", geojson: { type: "FeatureCollection", features: feats } });
        await new Promise((r) => { STATE.map.once("moveend", r); STATE.map.setView([56, -2.8], 10, { animate: false }); });
        await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
        const layer = ds.layer;
        // Copy the points canvas onto a 2D canvas so both modes read the same way.
        const copy = document.createElement("canvas");
        copy.width = layer._canvas.width; copy.height = layer._canvas.height;
        if (mode === "webgl") layer._draw();   // WebGL buffers are only readable in the frame they are drawn
        copy.getContext("2d").drawImage(layer._canvas, 0, 0);
        const ctx = copy.getContext("2d");
        const dpr = window.devicePixelRatio || 1;
        const alphaAt = (x, y) => ctx.getImageData(Math.round(x * dpr), Math.round(y * dpr), 1, 1).data[3];
        const hits = [], misses = [];
        for (let i = 0; i < 20; i++) {
          const p = layer._layerPoint(i).subtract(layer._pxBounds.min);
          hits.push(alphaAt(p.x, p.y));
          misses.push(alphaAt(p.x, p.y + 30));   // well clear of any point
        }
        FastPoints.disableWebGL = false;
        FastPoints.glMinPoints = 1000;
        return { mode: layer._mode, hits: hits, misses: misses };
      }, renderer);
      assert.equal(result.mode, renderer);
      assert.ok(result.hits.every((a) => a > 150), "point centres not drawn: " + result.hits);
      assert.ok(result.misses.every((a) => a === 0), "pixels drawn where no point is: " + result.misses);
    });
  }

  await check("GPU contexts are reused on hide/show and released on remove", async () => {
    const r = await page.evaluate(async () => {
      clearAll();
      FastPoints.glMinPoints = 1;
      const make = (n) => ({ type: "FeatureCollection", features: Array.from({ length: n }, (_, i) => ({ type: "Feature", properties: {}, geometry: { type: "Point", coordinates: [-3 + i * 0.001, 56] } })) });
      const added = [];
      for (let i = 0; i < 12; i++) added.push(addDataset({ name: "L" + i, geojson: make(5) }));
      const live = FastPoints.glLive, modes = added.map((d) => d.layer._mode);
      const gl = added[0].layer._gl;
      toggleVisible(added[0].id); toggleVisible(added[0].id); toggleVisible(added[0].id); toggleVisible(added[0].id);
      const reused = added[0].layer._gl === gl && FastPoints.glLive === live;
      clearAll();
      FastPoints.glMinPoints = 1000;
      return { live: live, webgl: modes.filter((m) => m === "webgl").length, reused: reused, after: FastPoints.glLive };
    });
    assert.equal(r.webgl, 8, "at most 8 WebGL layers");
    assert.equal(r.live, 8);
    assert.equal(r.reused, true);
    assert.equal(r.after, 0, "contexts released after clearing");
  });

  await check("late fields, object labels and removed table data stay correct", async () => {
    const result = await page.evaluate(() => {
      clearAll();
      const features = Array.from({length:5001}, () => ({type:"Feature",geometry:{type:"Point",coordinates:[0,0]},properties:{}}));
      features[5000].properties.late = "present";
      features[0].properties.name = {toString:null,valueOf:null};
      const ds = addDataset({name:"regression",geojson:OmaParse.validateFeatureCollection({type:"FeatureCollection",features})});
      Table.open(ds); Table.choose(0,false);
      const late = Table.columns.some(c => c.field === "late");
      const label = el("insp-ds").textContent;
      Table.close(); removeDataset(ds.id);
      return {late,label,last:Table.last,ds:Table.ds,order:Table.order,cache:ds.rowText};
    });
    assert.equal(result.late,true);
    assert.equal(result.label,'{"toString":null,"valueOf":null}');
    assert.equal(result.last,null); assert.equal(result.ds,null); assert.equal(result.order,null); assert.equal(result.cache,null);
  });

  await check("mixed datasets keep fast points and reuse GPU uploads while navigating", async () => {
    const result = await page.evaluate(async () => {
      clearAll();
      const features = Array.from({length:1200}, (_,i) => ({type:"Feature",properties:{id:i},geometry:{type:"Point",coordinates:[-3+i*0.0000001,56]}}));
      features.push({type:"Feature",properties:{},geometry:{type:"Polygon",coordinates:[[[-3.01,55.99],[-2.99,55.99],[-2.99,56.01],[-3.01,56.01],[-3.01,55.99]]]}});
      const ds = addDataset({name:"mixed",geojson:{type:"FeatureCollection",features}});
      STATE.map.setView([56,-3],22,{animate:false});
      const frame = () => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
      await frame();
      const group=ds.layers[0]._group, gl=group._gl;
      if (!gl) throw new Error("WebGL unavailable in mixed rendering regression");
      const center=STATE.map.latLngToLayerPoint([56,-3]);
      const x=Math.round((center.x-group._pxBounds.min.x)*(devicePixelRatio||1));
      const y=group._canvas.height-1-Math.round((center.y-group._pxBounds.min.y)*(devicePixelRatio||1));
      group._draw(); // read before the non-preserved WebGL buffer is presented
      const pixel=new Uint8Array(4); gl.readPixels(x,y,1,1,gl.RGBA,gl.UNSIGNED_BYTE,pixel);
      const hits=identify(center).length;
      let uploads=0;
      const data=gl.bufferData.bind(gl), sub=gl.bufferSubData.bind(gl);
      gl.bufferData=(...args)=>{uploads++;return data(...args)};
      gl.bufferSubData=(...args)=>{uploads++;return sub(...args)};
      STATE.map.panBy([15,0],{animate:false}); await frame();
      STATE.map.setZoom(21,{animate:false}); await frame();
      const fast=ds.layers.slice(0,1200).every(l=>l.isFastPoint);
      const live=FastPoints.glLive;
      clearAll();
      return {fast,uploads,alpha:pixel[3],hits,live,after:FastPoints.glLive};
    });
    assert.equal(result.fast,true); assert.equal(result.uploads,0);
    assert.ok(result.alpha>150,'split GPU coordinates stay accurate at zoom 22');
    assert.ok(result.hits>1); assert.ok(result.live>0); assert.equal(result.after,0);
  });

  await check("an old asynchronous table search cannot restore removed data", async () => {
    const result=await page.evaluate(async()=>{
      clearAll();
      const features=Array.from({length:20000},(_,i)=>({type:"Feature",geometry:{type:"Point",coordinates:[0,0]},properties:{id:i,name:"row "+i}}));
      const ds=addDataset({name:"table cancellation",geojson:{type:"FeatureCollection",features}});
      Table.open(ds); Table.query="row"; const pending=Table.refilter();
      clearAll(); await pending;
      return {last:Table.last,ds:Table.ds,order:Table.order};
    });
    assert.deepEqual(result,{last:null,ds:null,order:null});
  });


  /* ------------------------- floating inspector -------------------------- */
  const plots = (n, size, x0, y0, spread) => {
    let seed = 11; const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
    return { type: "FeatureCollection", features: Array.from({ length: n }, (_, i) => {
      const x = x0 + rnd() * spread, y = y0 + rnd() * spread / 2;
      return { type: "Feature", properties: { id: i, name: "Plot " + i, kind: i % 3 ? "Arable" : "Pasture" },
        geometry: { type: "Polygon", coordinates: [[[x, y], [x + size, y], [x + size * 0.6, y + size], [x, y + size], [x, y]]] } };
    }) };
  };
  const rect = (sel) => page.evaluate((s) => { const r = document.querySelector(s).getBoundingClientRect(); return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height }; }, sel);
  const overlaps = (a, b) => a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;

  await check("the feature panel floats over the map: opening and closing it never resizes or redraws the map", async () => {
    const at = await page.evaluate((fc) => {
      clearAll();
      const ds = addDataset({ name: "plots", geojson: fc });
      STATE.map.setView([55.9, -3.2], 12, { animate: false });
      window.__mapEvents = { resize: 0, update: 0 };
      STATE.map.on("resize", () => window.__mapEvents.resize++);
      STATE.renderer.on("update", () => window.__mapEvents.update++);
      const c = STATE.map.getSize().divideBy(2);
      const layer = ds.layers.filter((l) => l._parts.length).sort((a, b) =>
        STATE.map.layerPointToContainerPoint(a._rawPxBounds.getCenter()).distanceTo(c) - STATE.map.layerPointToContainerPoint(b._rawPxBounds.getCenter()).distanceTo(c))[0];
      const p = STATE.map.layerPointToContainerPoint(layer._rawPxBounds.getCenter()), m = STATE.map.getContainer().getBoundingClientRect();
      return { x: m.left + p.x, y: m.top + p.y, size: STATE.map.getSize() };
    }, plots(40, 0.004, -3.25, 55.88, 0.1));
    await page.mouse.click(at.x, at.y);
    await settle(); await settle();
    assert.equal(await page.locator("#inspector").isVisible(), true, "panel opens on click");
    let state = await page.evaluate(() => ({ size: STATE.map.getSize(), events: window.__mapEvents }));
    assert.deepEqual(state.size, at.size, "the map keeps its size");
    assert.deepEqual(state.events, { resize: 0, update: 0 }, "no resize and no full canvas update");
    // Keyboard: focus inside the panel, Esc closes it and focus goes back to the map.
    await page.focus("#insp-close");
    await page.keyboard.press("Escape");
    await settle();
    assert.equal(await page.locator("#inspector").isHidden(), true);
    assert.equal(await page.evaluate(() => document.activeElement === STATE.map.getContainer()), true, "focus returns to the map");
    state = await page.evaluate(() => ({ size: STATE.map.getSize(), events: window.__mapEvents }));
    assert.deepEqual(state.events, { resize: 0, update: 0 }, "closing does not resize either");
    // The close button works too, and "/" still jumps to the attribute filter.
    await page.mouse.click(at.x, at.y); await settle();
    await page.keyboard.press("/");
    assert.equal(await page.evaluate(() => document.activeElement.id), "attr-filter");
    await page.keyboard.press("Escape"); await page.keyboard.press("Escape");
    assert.equal(await page.locator("#inspector").isHidden(), true, "Esc in the filter clears it, a second Esc closes");
    await page.mouse.click(at.x, at.y); await settle();
    await page.click("#insp-close");
    assert.equal(await page.locator("#inspector").isHidden(), true);
  });

  await check("the floating panel keeps clear of the map controls and legend, in both themes and small windows", async () => {
    const at = await page.evaluate(() => {
      const ds = STATE.datasets[0];
      setColourBy(ds, "kind", "categories"); applyDatasetStyle(ds); renderLegend();
      const c = STATE.map.getSize().divideBy(2);
      const layer = ds.layers.filter((l) => l._parts.length)[0];
      STATE.hits = [{ ds: ds, layer: layer }]; STATE.hitIndex = 0; showSelection();
      return c;
    });
    assert.ok(at);
    await settle();
    const check = async (label) => {
      const insp = await rect("#inspector"), zoom = await rect(".leaflet-control-zoom"), attr = await rect(".leaflet-control-attribution"), wrap = await rect(".map-wrap");
      assert.equal(overlaps(insp, zoom), false, label + ": zoom buttons uncovered");
      assert.equal(overlaps(insp, attr), false, label + ": attribution uncovered");
      assert.ok(insp.left >= wrap.left && insp.right <= wrap.right && insp.top >= wrap.top && insp.bottom <= wrap.bottom, label + ": inside the map");
      if (await page.locator("#legend").isVisible()) assert.equal(overlaps(insp, await rect("#legend")), false, label + ": legend moved aside");
      return insp;
    };
    const wide = await check("wide");
    assert.ok(wide.width >= 340, "full width panel");
    for (const theme of [{ mode: "light", colors: { background: "#e1e2e7", dark_background: "#d0d5e3", foreground: "#3760bf", accent: "#2e7de9" } }, THEME]) {
      await page.evaluate((t) => OmaMap.applyTheme(t), theme);
      const colours = await page.evaluate(() => ({ panel: getComputedStyle(el("inspector")).backgroundColor, bar: getComputedStyle(document.querySelector(".status")).backgroundColor, text: getComputedStyle(el("insp-ds")).color, fg: getComputedStyle(document.body).color }));
      assert.equal(colours.panel, colours.bar, theme.mode + ": panel uses the theme's panel colour");
      assert.equal(colours.text, colours.fg, theme.mode + ": and its text colour");
    }
    for (const [w, h] of [[760, 560], [620, 480], [520, 420]]) {
      await page.setViewportSize({ width: w, height: h });
      await settle(); await settle();
      const insp = await check(w + "x" + h);
      assert.ok(insp.width >= 200 && insp.height >= 150, w + "x" + h + ": still usable (" + insp.width + "x" + insp.height + ")");
      assert.equal(await page.locator("#insp-close").isVisible(), true);
    }
    await page.setViewportSize({ width: 1440, height: 900 });
    await settle();
    await page.evaluate(() => clearSelection());
  });

  await check("selecting a row behind the panel brings the feature into the uncovered part of the map", async () => {
    const r = await page.evaluate(async () => {
      const ds = STATE.datasets[0];
      STATE.map.setView([55.9, -3.2], 14, { animate: false });
      // A feature just inside the right edge, where the panel will sit.
      const size = STATE.map.getSize();
      const target = ds.layers.findIndex((l) => { const b = l.getBounds(); const p = STATE.map.latLngToContainerPoint(b.getCenter()); return p.x > size.x - 250 && p.x < size.x - 60 && p.y > 100 && p.y < size.y - 100; });
      if (target < 0) throw new Error("No feature near the right edge");
      Table.open(ds);
      await new Promise((resolve) => { STATE.map.once("moveend", resolve); Table.choose(target, false); });
      const b = ds.layers[target].getBounds(), p = STATE.map.latLngToContainerPoint(b.getCenter());
      const m = STATE.map.getContainer().getBoundingClientRect(), insp = el("inspector").getBoundingClientRect();
      Table.close(); clearSelection();
      return { target, x: m.left + p.x, panelLeft: insp.left };
    });
    assert.ok(r.target >= 0, "found a feature near the right edge");
    assert.ok(r.x < r.panelLeft, "feature at " + Math.round(r.x) + " is left of the panel at " + Math.round(r.panelLeft));
  });

  /* ------------------------ large-layer fast path ------------------------ */
  await check("large polygon layers draw tiny shapes as matching rectangles; small layers draw as before", async () => {
    const r = await page.evaluate(async ([big, small]) => {
      clearAll();
      const frame = () => new Promise((res) => requestAnimationFrame(() => requestAnimationFrame(res)));
      const B = addDataset({ name: "dense", geojson: big }), S = addDataset({ name: "few", geojson: small });
      const marked = { big: B.layers.every((l) => l._omaBatch === true), small: S.layers.some((l) => l._omaBatch) };
      STATE.map.setView([55.75, -3.5], 9, { animate: false }); await frame();
      const R = STATE.renderer, ctx = R._ctx, cv = R._container;
      const coverage = () => { const d = ctx.getImageData(0, 0, cv.width, cv.height).data; let s = 0; for (let i = 3; i < d.length; i += 4) s += d[i]; return s / 255; };
      const full = () => { R._redrawBounds = null; R._redraw(); };
      const tinyOnScreen = B.layers.filter((l) => l._parts.length && l._rawPxBounds.max.x - l._rawPxBounds.min.x <= OmaBatch.TINY_PX && l._rawPxBounds.max.y - l._rawPxBounds.min.y <= OmaBatch.TINY_PX).length;
      // Count which layers Leaflet draws itself.
      let drawn = new Set();
      const spy = (l) => { const f = l._updatePath; l._updatePath = function () { drawn.add(this); return f.apply(this, arguments); }; };
      B.layers.forEach(spy); S.layers.forEach(spy);
      full();
      const fastCov = coverage();
      const leafletDrawn = { big: B.layers.filter((l) => drawn.has(l)).length, small: S.layers.filter((l) => drawn.has(l) || !l._parts.length).length };
      // The same picture drawn entirely by Leaflet.
      B.layers.forEach((l) => { l._omaBatch = false; }); full();
      const leafletCov = coverage();
      B.layers.forEach((l) => { l._omaBatch = true; }); full();
      // Hit-testing and the selection highlight still work on a tiny shape.
      const tiny = B.layers.find((l) => l._parts.length && l._rawPxBounds.max.x - l._rawPxBounds.min.x <= 1.5);
      onMapClick({ layerPoint: tiny._rawPxBounds.getCenter() });
      const hit = STATE.hits.some((h) => h.layer === tiny);
      drawn = new Set(); full();
      const selectedInFull = drawn.has(STATE.hits[0].layer) && STATE.hits[0].layer._omaHighlight === true;
      clearSelection();
      const unflagged = tiny._omaHighlight === false;
      // Restyle and visibility reach the fast path.
      const px = (l) => { const p = l._rawPxBounds.getCenter().subtract(R._bounds.min).multiplyBy(window.devicePixelRatio || 1); return Array.from(ctx.getImageData(Math.round(p.x), Math.round(p.y), 1, 1).data); };
      B.style.colour = "#ff0000"; B.style.byField = null; applyDatasetStyle(B); await frame(); await frame();
      const red = px(tiny);
      B.style.outline = "none"; B.style.colour = "#0000ff"; B.style.fillOpacity = 1; applyDatasetStyle(B); await frame(); await frame();
      const unoutlined = coverage();
      B.layers.forEach((l) => { l._omaBatch = false; }); full();
      const unoutlinedLeaflet = coverage();
      B.layers.forEach((l) => { l._omaBatch = true; }); full();
      B.style.outline = "same"; applyDatasetStyle(B); await frame(); await frame();
      toggleVisible(B.id); await frame(); await frame();
      const hidden = px(tiny);
      toggleVisible(B.id); await frame(); await frame();
      const shown = px(tiny);
      // Zoomed in, shapes are no longer tiny and Leaflet draws them in full.
      STATE.map.setView(tiny.getBounds().getCenter(), 15, { animate: false }); await frame();
      drawn = new Set(); full();
      const zoomedFull = B.layers.filter((l) => l._parts.length).every((l) => drawn.has(l));
      clearAll();
      return { marked, tinyOnScreen, leafletDrawn, smallCount: S.layers.length, ratio: fastCov / leafletCov, hit, selectedInFull, unflagged, red, unoutlined: unoutlined / Math.max(1, unoutlinedLeaflet), unoutlinedLeaflet, hidden, shown, zoomedFull };
    }, [plots(3000, 0.002, -4.5, 55.5, 2), plots(30, 0.002, -3.0, 55.6, 0.2)]);
    assert.deepEqual(r.marked, { big: true, small: false }, "only the large dataset opts in");
    assert.ok(r.tinyOnScreen > 2500, "most shapes are tiny at this zoom (" + r.tinyOnScreen + ")");
    assert.ok(r.leafletDrawn.big < 100, "tiny shapes skip Leaflet's path drawing (" + r.leafletDrawn.big + ")");
    assert.equal(r.leafletDrawn.small, r.smallCount, "small datasets are drawn by Leaflet as before");
    assert.ok(r.ratio > 0.9 && r.ratio < 1.1, "painted area matches Leaflet's within 10% (ratio " + r.ratio.toFixed(3) + ")");
    assert.equal(r.hit, true, "a tiny shape is still hit by a click");
    assert.equal(r.selectedInFull, true, "the selection is drawn in full by Leaflet");
    assert.equal(r.unflagged, true, "deselecting returns it to the fast path");
    assert.ok(r.red[0] > 200 && r.red[1] < 90 && r.red[3] > 200, "restyle repaints tiny shapes: " + r.red);
    // Without an outline only the fill shows; Leaflet has collapsed most of these
    // shapes to lines, which have no fill area, and the fast path agrees.
    assert.ok(r.unoutlinedLeaflet < 50 ? r.unoutlined * Math.max(1, r.unoutlinedLeaflet) < 50 : r.unoutlined > 0.85 && r.unoutlined < 1.15,
      "unoutlined shapes paint like Leaflet's (ratio " + r.unoutlined + ", Leaflet " + r.unoutlinedLeaflet + ")");
    assert.equal(r.hidden[3], 0, "hiding the dataset clears them");
    assert.ok(r.shown[3] > 200, "showing it draws them again");
    assert.equal(r.zoomedFull, true, "zoomed in, every shape is drawn by Leaflet");
  });

  await check("legend filtering toggles, isolates, prunes selection, updates the table and persists in profiles", async () => {
    await page.evaluate(() => {
      clearAll();
      addDataset({
        name: "valves",
        geojson: {
          type: "FeatureCollection",
          features: [
            { type: "Feature", properties: { name: "V1", status: "In service", flow: -4.5 }, geometry: { type: "Point", coordinates: [-3.19, 55.95] } },
            { type: "Feature", properties: { name: "V2", status: "In service", flow: "=1+1" }, geometry: { type: "Point", coordinates: [-3.18, 55.95] } },
            { type: "Feature", properties: { name: "V3", status: "Planned", flow: 12 }, geometry: { type: "Point", coordinates: [-3.17, 55.95] } },
            { type: "Feature", properties: { name: "V4", status: "Out of service", flow: 8 }, geometry: { type: "Point", coordinates: [-3.16, 55.95] } }
          ]
        }
      });
      renderLayerList();
      STATE.map.setView([55.95, -3.175], 14, { animate: false });
    });
    await page.locator('button[aria-label="Style valves"]').click();
    await page.locator(".style-editor .st-row", { hasText: "Colour by" }).locator("select").selectOption("status");
    await settle();
    await page.locator('button[aria-label="Attribute table for valves"]').click();
    await page.waitForFunction(() => document.getElementById("tp-count").textContent === "4 rows");

    const v1Pt = await page.evaluate(() => {
      const p = STATE.map.latLngToContainerPoint([55.95, -3.19]);
      const r = document.getElementById("map").getBoundingClientRect();
      return { x: r.left + p.x, y: r.top + p.y };
    });
    await page.mouse.click(v1Pt.x, v1Pt.y);
    assert.equal(await page.locator("#inspector").isHidden(), false);

    const inServiceRow = page.locator("#legend .lg-row", { hasText: "In service" });
    await inServiceRow.click();
    await settle();
    assert.equal(await page.locator("#inspector").isHidden(), true, "hiding the selected class clears selection");
    assert.equal(await page.locator("#legend .lg-row", { hasText: "In service" }).getAttribute("aria-pressed"), "false");
    assert.equal(await page.locator("#tp-count").textContent(), "2 of 4 rows");
    const hitHidden = await page.evaluate(() => identify(STATE.map.latLngToLayerPoint([55.95, -3.19])).length);
    assert.equal(hitHidden, 0, "hidden class cannot be hit-tested");
    const alphaHidden = await page.evaluate(() => {
      const ds = STATE.datasets[0], cv = ds.layer._canvas, ctx = cv.getContext("2d");
      const lp = STATE.map.latLngToLayerPoint([55.95, -3.19]).subtract(ds.layer._pxBounds.min);
      const dpr = window.devicePixelRatio || 1;
      return ctx.getImageData(Math.round(lp.x * dpr), Math.round(lp.y * dpr), 1, 1).data[3];
    });
    assert.equal(alphaHidden, 0, "hidden point paints zero alpha");

    await page.locator("#legend .lg-row", { hasText: "Planned" }).dblclick();
    await settle();
    assert.equal(await page.locator("#tp-count").textContent(), "1 of 4 rows");

    const [profDownload] = await Promise.all([
      page.waitForEvent("download", { timeout: 5000 }),
      page.keyboard.press("Control+s")
    ]);
    const profPath = path.join(OUT, "valves-filtered.omamap");
    await profDownload.saveAs(profPath);
    await page.evaluate(() => clearAll());
    await page.setInputFiles("#file-input", profPath);
    await page.waitForFunction(() => STATE.datasets.length === 1 && document.getElementById("loading").hidden);
    await page.locator('button[aria-label="Attribute table for valves"]').click();
    await settle();
    assert.equal(await page.locator("#tp-count").textContent(), "1 of 4 rows", "saved profile preserves isolated legend class");

    await page.locator("#legend .lg-reset").click();
    await settle();
    await page.waitForFunction(() => document.getElementById("tp-count").textContent === "4 rows");
    const alphaShown = await page.evaluate(() => {
      const ds = STATE.datasets[0], cv = ds.layer._canvas, ctx = cv.getContext("2d");
      const lp = STATE.map.latLngToLayerPoint([55.95, -3.19]).subtract(ds.layer._pxBounds.min);
      const dpr = window.devicePixelRatio || 1;
      return ctx.getImageData(Math.round(lp.x * dpr), Math.round(lp.y * dpr), 1, 1).data[3];
    });
    assert.ok(alphaShown > 180, "resetting legend filter restores painted point");
  });

  await check("table exports filtered and sorted rows as formula-safe CSV and GeoJSON that re-import cleanly", async () => {
    await page.locator("#legend .lg-row", { hasText: "Out of service" }).click();
    await settle();
    await page.fill("#tp-search", "In service");
    await page.waitForFunction(() => document.getElementById("tp-count").textContent === "2 of 4 rows");
    await page.locator(".tp-hcell", { hasText: "name" }).click();
    await page.locator(".tp-hcell", { hasText: "name" }).click();
    await settle();

    const [csvDownload] = await Promise.all([
      page.waitForEvent("download", { timeout: 5000 }),
      page.locator("#tp-export-csv").click({ timeout: 5000 })
    ]);
    assert.equal(csvDownload.suggestedFilename(), "valves.csv");
    const csvPath = path.join(OUT, "valves-export.csv");
    await csvDownload.saveAs(csvPath);
    const csvLines = fs.readFileSync(csvPath, "utf8").trim().split(/\r?\n/);
    assert.deepEqual(csvLines, [
      "name,status,flow,latitude,longitude",
      "V2,In service,'=1+1,55.95,-3.18",
      "V1,In service,-4.5,55.95,-3.19"
    ]);

    const [geoDownload] = await Promise.all([
      page.waitForEvent("download", { timeout: 5000 }),
      page.locator("#tp-export-geojson").click({ timeout: 5000 })
    ]);
    assert.equal(geoDownload.suggestedFilename(), "valves.geojson");
    const geoPath = path.join(OUT, "valves-export.geojson");
    await geoDownload.saveAs(geoPath);
    const geo = JSON.parse(fs.readFileSync(geoPath, "utf8"));
    assert.deepEqual(geo.features.map((f) => f.properties.name), ["V2", "V1"]);

    await page.setInputFiles("#file-input", [csvPath, geoPath]);
    await page.waitForFunction(() => STATE.datasets.length === 3 && document.getElementById("loading").hidden);
    const counts = await page.evaluate(() => STATE.datasets.map((d) => d.name + ":" + d.featureCount));
    assert.deepEqual(counts, ["valves:4", "valves-export:2", "valves-export:2"]);
  });
  await check("sorted CSV edits preserve multiline text, validate coordinates, export, undo and reopen", async () => {
    await page.evaluate(() => clearAll());
    await page.setInputFiles("#file-input", {
      name: "grid.csv", mimeType: "text/csv",
      buffer: Buffer.from('name,code,easting,northing\nZulu,003,325000,675000\n"Alpha\nBeta",004,326000,676000\n')
    });
    await page.waitForFunction(() => STATE.datasets.length === 1 && document.getElementById("loading").hidden);
    await page.evaluate(() => Table.open(STATE.datasets[0]));
    await page.locator(".tp-hcell", { hasText: "name" }).click();
    await settle();
    const features = () => page.evaluate(() => STATE.datasets[0].features);
    const before = await features();
    await page.locator(".tp-row").first().click();
    await page.click("#tp-edit");
    const code = page.getByLabel("code", { exact: true });
    const east = page.getByLabel("easting", { exact: true });
    await code.fill("discard");
    await page.keyboard.press("Escape");
    assert.deepEqual(await features(), before);
    await page.click("#tp-edit");
    await code.fill("0007");
    await east.fill("700001");
    await page.click("#tp-edit-apply");
    assert.equal(await east.getAttribute("aria-invalid"), "true");
    assert.deepEqual(await features(), before);
    await east.fill("327000");
    await page.click("#tp-edit-apply");
    await settle();
    const after = await features();
    assert.deepEqual(after[0], before[0]);
    assert.equal(after[1].properties.name, "Alpha\nBeta");
    assert.equal(after[1].properties.code, "0007");
    assert.deepEqual(after[1].geometry.coordinates, await page.evaluate(() => OmaParse.bngToWgs84(327000, 676000)));
    const ll = await page.evaluate(() => STATE.datasets[0].layers[1].getLatLng());
    assert.deepEqual([ll.lng, ll.lat], after[1].geometry.coordinates);
    const [csv] = await Promise.all([page.waitForEvent("download"), page.click("#tp-export-csv")]);
    assert.match(fs.readFileSync(await csv.path(), "utf8"), /"Alpha\nBeta",0007,327000,676000/);
    const [profile] = await Promise.all([page.waitForEvent("download"), page.click("#btn-save")]);
    const saved = path.join(OUT, "edited.omamap");
    await profile.saveAs(saved);
    await page.click("#tp-undo");
    assert.deepEqual(await features(), before);
    await page.evaluate(() => clearAll());
    await page.setInputFiles("#file-input", saved);
    await page.waitForFunction(() => STATE.datasets.length === 1 && document.getElementById("loading").hidden);
    assert.deepEqual(await features(), after);
    assert.equal(await page.evaluate(() => STATE.datasets[0].coordFields.crs), "bng");
  });


  const recordsAction = async (selector) => {
    await page.click("#tp-records");
    await page.click(selector);
  };

  await check("narrow table adds a validated BNG row, updates the map and undoes it", async () => {
    await page.evaluate(() => clearAll());
    await page.setViewportSize({ width: 800, height: 760 });
    await page.setInputFiles("#file-input", {
      name: "points.tsv", mimeType: "text/tab-separated-values",
      buffer: Buffer.from("code\tx\ty\n01\t325000\t675000\n")
    });
    await page.waitForFunction(() => STATE.datasets.length === 1 && el("loading").hidden);
    await page.evaluate(() => Table.open(STATE.datasets[0]));
    await settle();
    assert.ok(await page.locator(".tp-head").evaluate(h => h.scrollWidth <= h.clientWidth && h.scrollHeight <= h.clientHeight));
    await page.click(".tp-row");
    await page.click("#tp-records");
    assert.ok(await page.isDisabled("#tp-delete"));
    assert.match(await page.textContent("#tp-delete-reason"), /last row/);
    await page.click("#tp-add");
    await page.fill('[data-field="code"]', "0003");
    await page.fill('[data-field="x"]', "700001");
    await page.fill('[data-field="y"]', "665560");
    await page.click("#tp-edit-apply");
    assert.match(await page.textContent("#tp-edit-error"), /British National Grid/);
    assert.equal(await page.evaluate(() => Table.ds.features.length), 1);
    await page.fill('[data-field="x"]', "259010");
    await page.click("#tp-edit-apply");
    await settle();
    assert.equal(await page.textContent("#tp-count"), "2 rows");
    assert.equal(await page.textContent("#tp-dataset option:checked"), "points (2)");
    assert.ok(await page.evaluate(() => {
      const ds = Table.ds, ll = ds.layers[1].getLatLng();
      const [x, y] = OmaParse.bngToWgs84(259010, 665560);
      return ll.lng === x && ll.lat === y && ds.features[1].properties.code === "0003" &&
        currentHit().layer === ds.layers[0] && ds.spatial.west === x;
    }));
    await page.check('.tp-row[data-index="1"] input');
    await recordsAction("#tp-bulk");
    assert.deepEqual(await page.locator("#tp-bulk-field option").allTextContents(), ["code"]);
    await page.click("#tp-edit-cancel");
    await page.click("#tp-undo");
    assert.equal(await page.textContent("#tp-count"), "1 row");
    assert.equal(await page.evaluate(() => Table.checked.size), 0);
    await page.setViewportSize({ width: 1440, height: 900 });
  });

  await check("delete confirms a sorted single row, clears stale hits and restores file order", async () => {
    const before = await page.evaluate(() => {
      clearAll();
      const features = ["Zulu", "Alpha", "Bravo"].map((name, id) => ({
        type: "Feature", id, properties: { name }, geometry: { type: "LineString", coordinates: [[id, 50], [id, 51]] }
      }));
      Table.open(addDataset({ name: "paths", geojson: { type: "FeatureCollection", features } }));
      return features;
    });
    await page.locator(".tp-hcell", { hasText: "name" }).click();
    await settle();
    await page.locator(".tp-row").first().click();
    await page.check('.tp-row[data-index="2"] input');
    await page.click("#tp-records");
    assert.ok(await page.isDisabled("#tp-add"));
    let message;
    page.once("dialog", d => { message = d.message(); return d.dismiss(); });
    await page.click("#tp-delete");
    assert.match(message, /row #2.*paths/);
    assert.deepEqual(await page.evaluate(() => Table.ds.features), before);
    page.once("dialog", d => d.accept());
    await recordsAction("#tp-delete");
    await settle();
    assert.deepEqual(await page.evaluate(() => Table.ds.features), [before[0], before[2]]);
    assert.ok(await page.isHidden("#inspector"));
    assert.ok(await page.evaluate(() => !currentHit() && Table.selected === -1 && Table.checked.size === 0 &&
      Table.ds.layers[1].feature.id === 2 && Table.ds.layers[1]._omaIndex === 1));
    await page.click("#tp-undo");
    await settle();
    assert.deepEqual(await page.evaluate(() => Table.ds.features), before);
    assert.deepEqual(await page.evaluate(() => Table.order), [1, 2, 0]);
  });

  await check("bulk update respects search and legend filters, virtual rows, selection and types", async () => {
    const before = await page.evaluate(() => {
      clearAll();
      const features = Array.from({ length: 300 }, (_, i) => ({
        type: "Feature", id: i, geometry: { type: "Point", coordinates: [-3 + i / 1000, 56] },
        properties: { name: i % 2 ? "South" : "North", status: i % 3 ? "Open" : "Closed", score: i }
      }));
      const ds = addDataset({ name: "places", geojson: { type: "FeatureCollection", features } });
      setColourBy(ds, "status", "categories", false);
      renderLegend();
      Table.open(ds);
      return features;
    });
    await settle();
    await page.click('.tp-row[data-index="2"]');
    await page.check('.tp-row[data-index="0"] input');
    await page.check('.tp-row[data-index="1"] input');
    await page.check('.tp-row[data-index="2"] input');
    assert.equal(await page.evaluate(() => currentHit().layer._omaIndex), 2);
    await page.fill("#tp-search", "North");
    await page.waitForFunction(() => Table.order.length === 150);
    assert.deepEqual(await page.evaluate(() => Array.from(Table.checked)), [0, 2]);
    await page.locator("#legend .lg-row", { hasText: "Closed" }).click();
    await settle();
    assert.deepEqual(await page.evaluate(() => Array.from(Table.checked)), [2]);
    await recordsAction("#tp-clear");
    assert.ok(await page.isDisabled("#tp-bulk"));
    await page.click("#tp-all");
    assert.equal(await page.textContent("#tp-bulk"), "Bulk update (100)");
    assert.ok(await page.locator(".tp-row").count() < 100);
    await page.click("#tp-bulk");
    assert.equal(await page.textContent("#tp-edit-apply"), "Apply to 100 rows");
    await page.selectOption("#tp-bulk-field", "score");
    await page.fill("#tp-bulk-value", "invalid");
    await page.click("#tp-edit-apply");
    assert.match(await page.textContent("#tp-edit-error"), /finite number/);
    assert.deepEqual(await page.evaluate(() => Table.ds.features), before);
    await page.fill("#tp-bulk-value", "404");
    await page.click("#tp-edit-apply");
    await settle();
    assert.match(await page.textContent("#insp-attrs"), /404/);
    assert.ok(await page.evaluate(() => Table.ds.features.every((f, i) =>
      f.properties.score === (i % 2 === 0 && i % 3 ? 404 : i))));
    assert.equal(await page.evaluate(() => Table.checked.size), 0);
    await page.click("#tp-undo");
    assert.deepEqual(await page.evaluate(() => Table.ds.features), before);
    await recordsAction("#tp-all");
    await page.click("#tp-bulk");
    await page.selectOption("#tp-bulk-field", "status");
    await page.fill("#tp-bulk-value", "Closed");
    await page.click("#tp-edit-apply");
    await settle();
    assert.equal(await page.textContent("#tp-count"), "0 of 300 rows");
    assert.ok(await page.isHidden("#inspector"));
    assert.equal(await page.locator("#legend .lg-row", { hasText: "Closed" }).getAttribute("aria-pressed"), "false");
    await page.click("#tp-undo");
    await settle();
    assert.equal(await page.textContent("#tp-count"), "100 of 300 rows");
    assert.deepEqual(await page.evaluate(() => Table.ds.features), before);
  });

  await check("no page errors", async () => { assert.deepEqual(errors, []); });

  await browser.close();
  server.close();
  console.log(results.join("\n"));
})().catch((e) => { console.error(e); process.exit(1); });
