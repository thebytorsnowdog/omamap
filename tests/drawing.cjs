"use strict";
// Run with CHROMIUM=/usr/bin/google-chrome-stable node tests/drawing.cjs.
// Use only files from core, including the real parser worker and Leaflet.
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { chromium } = require("playwright-core");

async function openMap(t) {
  const browser = await chromium.launch({
    executablePath: process.env.CHROMIUM || "/usr/bin/chromium"
  });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  page.setDefaultTimeout(5000);
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  t.after(() => assert.deepEqual(errors, []));
  const origin = "http://127.0.0.1";
  await page.route("**/*", route => {
    const url = new URL(route.request().url());
    if (url.origin !== origin || !/^\/(vendor\/)?[\w.-]+\.(html|js|css)$/.test(url.pathname)) return route.abort();
    return route.fulfill({ path: path.join(__dirname, "../core", url.pathname) });
  });
  await page.goto(origin + "/index.html");
  await page.waitForSelector("#draw-layer option", { state: "attached" });
  const map = page.locator("#map");
  const handles = page.locator(".draw-vertex");
  const click = selector => page.locator(selector).click();
  const place = (x, y) => map.click({ position: { x, y } });
  const draw = type => click('[data-draw="' + type + '"]');
  const features = () => page.evaluate(() => STATE.datasets[0].features);
  const drag = async (index, dx, dy) => {
    const box = await handles.nth(index).boundingBox();
    const x = box.x + box.width / 2, y = box.y + box.height / 2;
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x + dx, y + dy, { steps: 8 });
    await page.mouse.up();
  };
  return { page, click, draw, place, handles, features, drag };
}

test("draft gestures, undo, escape, new layer, selection isolation and stale target", async t => {
  const { page, click, draw, place, handles, features, drag } = await openMap(t);
  await draw("LineString");
  await place(200, 230);
  assert.ok(await page.isDisabled("#draw-finish"));
  await place(350, 280);
  await click("#draw-undo");
  assert.equal(await handles.count(), 1);
  await page.keyboard.press("Control+z");
  assert.equal(await handles.count(), 0);
  await page.keyboard.press("Escape");
  assert.equal(await page.evaluate(() => STATE.datasets.length), 0);
  assert.ok(await page.evaluate(() => STATE.map.doubleClickZoom.enabled()));

  await draw("Polygon");
  await place(200, 300);
  await place(330, 300);
  await place(410, 300);
  await click("#draw-finish");
  assert.match(await page.textContent("#draw-hint"), /area/);
  assert.equal(await page.evaluate(() => STATE.datasets.length), 0);
  await drag(1, 0, 100);
  await click("#draw-finish");
  const original = await features();
  const ring = original[0].geometry.coordinates[0];
  assert.equal(ring.length, 4);
  assert.deepEqual(ring[0], ring[3]);
  assert.deepEqual(original[0].properties, {});
  assert.equal(await handles.count(), 0);

  await place(100, 200);
  assert.ok(await page.isHidden("#inspector"));
  await place(320, 330);
  assert.ok(await page.isVisible("#inspector"));
  await click("#draw-reshape");
  await drag(0, 50, 40);
  await place(100, 200);
  assert.equal(await handles.count(), 3);
  await click("#draw-cancel");
  assert.deepEqual(await features(), original);
  assert.ok(await page.isVisible("#inspector"));

  await draw("Point");
  await place(190, 150);
  assert.equal(await page.evaluate(() => currentHit().layer._omaIndex), 0);
  await click('[aria-label="Hide Drawing"]');
  assert.equal(await handles.count(), 0);
  assert.ok(await page.isHidden("#draw-finish"));
  assert.deepEqual(await features(), original);
});

test("CSV blocks drawing and a selected 3D feature cannot be reshaped", async t => {
  const { page, click } = await openMap(t);
  await page.setInputFiles("#file-input", { name: "places.csv", mimeType: "text/csv",
    buffer: Buffer.from("longitude,latitude,name\n-4,56,Sample\n") });
  await page.waitForFunction(() => STATE.datasets.length === 1 && el("loading").hidden);
  assert.ok(await page.isDisabled('[data-draw="Point"]'));
  assert.match(await page.textContent("#draw-hint"), /CSV/);
  await page.selectOption("#draw-layer", "");
  assert.ok(await page.isEnabled('[data-draw="Point"]'));
  await page.setInputFiles("#file-input", { name: "heights.geojson", mimeType: "application/geo+json",
    buffer: Buffer.from(JSON.stringify({ type: "Point", coordinates: [-4, 56, 10] })) });
  await page.waitForFunction(() => STATE.datasets.length === 2 && el("loading").hidden);
  await click('[aria-label="Attribute table for heights"]');
  await click("#tp-body .tp-row");
  assert.ok(await page.isDisabled("#draw-reshape"));
  assert.match(await page.textContent("#draw-hint"), /Z or M/);
});

test("integrated records commit appends and reshapes each simple geometry by dragging", async t => {
  const { page, click, draw, place, handles, features, drag } = await openMap(t);
  assert.equal(await page.evaluate(() => typeof window.commitGeometryEdit), "function", "Integrate the records worker first");
  await draw("Point");
  await place(220, 240);
  await click("#draw-finish");
  for (const [type, count] of [["Point", 1], ["LineString", 2], ["Polygon", 3]]) {
    await draw(type);
    await place(300, 250);
    if (count > 1) await place(470, 240);
    if (count > 2) await place(400, 420);
    await click("#draw-finish");
    const before = await features();
    assert.equal(before.length, count + 1);
    assert.equal(before[count].geometry.type, type);
    assert.deepEqual(before[count].properties, {});
    assert.equal(await page.evaluate(() => currentHit().layer._omaIndex), count);

    await click("#draw-reshape");
    assert.equal(await handles.count(), count);
    await drag(0, 45, 30);
    assert.deepEqual(await features(), before, "a drag must only change the draft");
    await click("#draw-finish");
    const after = await features();
    assert.equal(after.length, before.length);
    assert.deepEqual(after.slice(0, count), before.slice(0, count));
    const coords = after[count].geometry.coordinates;
    const first = type === "Point" ? coords : type === "Polygon" ? coords[0][0] : coords[0];
    const expected = await page.evaluate(() => {
      const p = STATE.map.containerPointToLatLng([345, 280]);
      return [p.lng, p.lat];
    });
    assert.deepEqual(first, expected);
    if (type === "Polygon") assert.deepEqual(coords[0][3], first);
    assert.equal(await handles.count(), 0);
  }
});
