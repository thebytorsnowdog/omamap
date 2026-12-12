"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const core = path.join(__dirname, "..", "core");
const point = (x) => ({ type: "Point", coordinates: [x, 55] });
const feature = (id, properties) => ({ type: "Feature", id, properties, geometry: point(id) });
const plain = (obj) => JSON.parse(JSON.stringify(obj));

// Use the real parser, dataset builder, styling, spatial index and undo stack.
// Substitute just the browser rendering surfaces.
async function workspace(data, name = "sites.geojson") {
  const ctx = vm.createContext({
    document: { addEventListener() {} }, window: {}, TextDecoder, structuredClone, Table: { onDatasetEdited() {} },
    Papa: require(path.join(core, "vendor/papaparse.min.js")),
    L: { geoJSON: () => ({}), latLng: (lat, lng) => ({ lat, lng }) },
    OmaBatch: { MIN_FEATURES: 10000 },
    FastPoints: class {
      fillItems(items) { this.items = items; }
      getLayers() { return this.items.map(p => ({ feature: p.feature, _omaIndex: p.index })); }
      addTo() {}
      bringToFront() {}
      dispose() {}
    }
  });
  for (const file of ["parse", "style", "spatial", "app"]) {
    vm.runInContext(fs.readFileSync(path.join(core, file + ".js"), "utf8"), ctx);
  }
  vm.runInContext(`
    renderLayerList = renderLegend = styleFeatureLayer = function () {};
    this.state = STATE;
  `, ctx);
  const input = typeof data === "string" ? data : JSON.stringify({ type: "FeatureCollection", features: data });
  const [parsed] = await ctx.OmaParse.parseBytes(name, new TextEncoder().encode(input).buffer);
  ctx.ds = ctx.addDataset(parsed);
  return ctx;
}

test("CSV and TSV additions use mapped fields, preserve text, validate and undo", async () => {
  for (const [ext, separator] of [["csv", ","], ["tsv", "\t"]]) {
    const c = await workspace("Code,Latitude,GPS X,Note\n01,56,-3,ok\n".replaceAll(",", separator), "a." + ext);
    const { ds } = c;
    const values = { Code: "0007", Latitude: "55.30", "GPS X": "-4.1" };
    for (const Latitude of ["", "91", "56N"]) {
      assert.throws(() => c.addDatasetRecord(ds, { ...values, Latitude }), e => e.field === "Latitude");
    }
    assert.equal(ds.undoStack.length, 0);
    c.addDatasetRecord(ds, values);
    assert.deepEqual(plain(ds.features[1].properties), { ...values, Note: "" });
    assert.deepEqual(plain(ds.features[1].geometry.coordinates), [-4.1, 55.3]);
    assert.equal(ds.featureCount, 2);
    assert.equal(ds.spatial.west, -4.1);
    c.undoDatasetEdit(ds);
    assert.equal(ds.featureCount, 1);
    assert.equal(ds.spatial.west, -3);
    assert.throws(() => c.deleteDatasetRecord(ds, 0), /last|only/i);
    assert.throws(() => c.commitGeometryEdit(ds, null, point(0)), /CSV/);
  }
});

test("TXT additions follow detected BNG x/y and block bulk coordinate changes", async () => {
  const c = await workspace("code,x,y\n01,325000,675000\n", "grid.txt");
  const { ds } = c;
  assert.throws(() => c.addDatasetRecord(ds, { x: "700001", y: "50" }), /British National Grid/);
  c.addDatasetRecord(ds, { x: "259010", y: "665560" });
  assert.deepEqual(ds.features[1].geometry.coordinates, c.OmaParse.bngToWgs84(259010, 665560));
  for (const f of ["x", "y"]) assert.throws(() => c.bulkUpdateDatasetRecords(ds, [0, 1], f, "20"), /coordinate/i);
  c.bulkUpdateDatasetRecords(ds, [0, 1], "code", "0002");
  assert.deepEqual(plain(ds.features.map(f => f.properties.code)), ["0002", "0002"]);
  c.undoDatasetEdit(ds);
  assert.deepEqual(plain(ds.features.map(f => f.properties.code)), ["01", ""]);
});

test("delete, add geometry, replace geometry and single edit undo in exact order", async () => {
  const original = [feature(1, { a: 1 }), feature(2, {}), feature(3, { a: 3 })];
  const c = await workspace(original);
  const { ds } = c;
  assert.throws(() => c.addDatasetRecord(ds, {}), /CSV/);
  assert.throws(() => c.deleteDatasetRecord(ds, -1), /index/i);
  assert.throws(() => c.commitGeometryEdit(ds, 3, point(0)), /index/i);
  assert.throws(() => c.commitGeometryEdit(ds, null, point(181)), /bounds/);
  assert.equal(ds.undoStack.length, 0);
  c.deleteDatasetRecord(ds, 1);
  assert.deepEqual(plain(ds.features), [original[0], original[2]]);
  assert.equal(ds.layers[1]._omaIndex, 1);
  assert.equal(ds.layers[1].feature.id, 3);
  assert.equal(c.commitGeometryEdit(ds, null, point(4)), 2);
  assert.deepEqual(plain(ds.features[2]), { type: "Feature", id: 2, geometry: point(4), properties: {} });
  assert.equal(c.commitGeometryEdit(ds, 1, point(-6)), 1);
  assert.deepEqual(plain(ds.features[1]), { ...original[2], geometry: point(-6) });
  assert.equal(ds.spatial.west, -6);
  c.editDatasetRecord(ds, 1, { a: "10" });
  assert.equal(ds.undoStack.length, 4);
  c.undoDatasetEdit(ds);
  assert.equal(ds.features[1].properties.a, 3);
  c.undoDatasetEdit(ds);
  assert.deepEqual(plain(ds.features[1]), original[2]);
  c.undoDatasetEdit(ds);
  c.undoDatasetEdit(ds);
  assert.deepEqual(plain(ds.features), original);
  assert.equal(ds.undoStack.length, 0);
});

test("GeoPackage drawings get unused positive safe IDs and undo restores the original layer", async () => {
  const original = [feature(1, {}), feature(2, {}), { ...feature(3, {}), id: Number.MAX_SAFE_INTEGER }];
  const layer = { type: "FeatureCollection", name: "sites", features: original };
  const c = await workspace(JSON.stringify({ layers: [layer] }), "sites.gpkg");
  const { ds } = c;
  c.commitGeometryEdit(ds, null, point(4));
  c.commitGeometryEdit(ds, null, point(5));
  const saved = plain(ds.features);
  assert.deepEqual(saved.slice(0, 3), original);
  assert.equal(new Set(saved.map(f => f.id)).size, 5);
  assert.ok(saved.slice(3).every(f => Number.isSafeInteger(f.id) && f.id > 0));
  c.undoDatasetEdit(ds);
  assert.deepEqual(plain(ds.features), saved.slice(0, 4));
  c.undoDatasetEdit(ds);
  assert.deepEqual(plain(ds.features), original);
});

test("drawings stay ID-less on layers with missing or string IDs", async () => {
  const noId = { type: "Feature", properties: {}, geometry: point(2) };
  for (const original of [[noId], [feature(1, {}), noId], [feature(1, {}), { ...noId, id: "2" }]]) {
    const c = await workspace(original);
    const index = c.commitGeometryEdit(c.ds, null, point(3));
    assert.equal(Object.hasOwn(c.ds.features[index], "id"), false);
    c.undoDatasetEdit(c.ds);
    assert.deepEqual(plain(c.ds.features), original);
  }
});

test("bulk update is atomic across mixed types, missing keys, nested values and workspace limits", async () => {
  const original = [feature(1, { n: "01", on: true }), feature(2, { n: 2, on: null }),
    feature(3, { n: null }), feature(4, { n: { a: 1 }, on: false })];
  const c = await workspace(original);
  const { ds } = c;
  const bulk = (...args) => c.bulkUpdateDatasetRecords(ds, ...args);
  assert.throws(() => bulk([0, 1], "n", "bad"), /finite number/);
  assert.throws(() => bulk([0, 3], "n", "2"), /nested/i);
  assert.throws(() => bulk([0, 4], "on", "true"), /index/i);
  for (const f of ["__proto__", "constructor", "prototype", "unknown"]) assert.throws(() => bulk([0], f, "1"));
  c.state.datasets.push({ geojson: { estimatedBytes: c.OmaParse.LIMITS.workspaceBytes, features: [], coordinateCount: 0 } });
  assert.throws(() => bulk([0, 1], "n", "7"), /Workspace/);
  c.state.datasets.pop();
  assert.deepEqual(plain(ds.features), original);
  assert.equal(ds.undoStack.length, 0);
  bulk([1, 0], "n", "003");
  assert.equal(ds.features[0].properties.n, "003");
  assert.equal(ds.features[1].properties.n, 3);
  bulk([0, 1, 2], "on", "false");
  assert.deepEqual(plain(ds.features.slice(0, 3).map(f => f.properties.on)), [false, false, false]);
  bulk([0, 1], "on", "false");
  assert.equal(ds.undoStack.length, 2, "no-op does not consume undo");
  c.undoDatasetEdit(ds);
  assert.equal(Object.hasOwn(ds.features[2].properties, "on"), false);
  c.undoDatasetEdit(ds);
  assert.deepEqual(plain(ds.features), original);
});

test("large bulk update validates once and leaves unselected features untouched", async () => {
  const c = await workspace(Array.from({ length: 5000 }, (_, i) => feature(i % 100, { n: i })));
  const { ds } = c;
  const validate = c.OmaParse.validateFeatureCollection;
  let validations = 0;
  c.OmaParse.validateFeatureCollection = (fc) => { validations++; return validate(fc); };
  c.bulkUpdateDatasetRecords(ds, new Set(ds.features.map((_, i) => i).slice(1)), "n", "42");
  assert.equal(validations, 1);
  assert.equal(ds.features[0].properties.n, 0);
  assert.ok(ds.features.slice(1).every(f => f.properties.n === 42));
  assert.equal(ds.undoStack.length, 1);
  c.undoDatasetEdit(ds);
  assert.ok(ds.features.every((f, i) => f.properties.n === i));
});
