"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const core = path.join(__dirname, "..", "core");
globalThis.self = globalThis;
globalThis.fflate = require(path.join(core, "vendor/fflate.js"));
globalThis.shp = require(path.join(core, "vendor/shp.js"));
globalThis.Papa = require(path.join(core, "vendor/papaparse.min.js"));
const P = require(path.join(core, "parse.js"));

const bytes = (s) => new TextEncoder().encode(s).buffer;

function datasetFromParsed(parsed) {
  return {
    features: parsed.geojson.features,
    fields: parsed.geojson.fields,
    geojson: parsed.geojson,
    sourceFormat: parsed.sourceFormat || null,
    coordFields: parsed.coordFields || null
  };
}

test("CSV edits keep text values including leading zeros and validate WGS84 coordinates", async () => {
  const [parsed] = await P.parseBytes("stations.csv", bytes(
    "code,name,latitude,longitude\n007,Waverley,55.952,-3.189\n008,Haymarket,55.946,-3.218\n"
  ));
  assert.equal(parsed.sourceFormat, "csv");
  assert.deepEqual(parsed.coordFields, { crs: "wgs84", x: "longitude", y: "latitude" });
  const ds = datasetFromParsed(parsed);

  const ok = P.prepareRecordEdit(ds, 1, [
    { field: "code", value: "0042" },
    { field: "name", value: "Haymarket West" },
    { field: "latitude", value: "55.980" },
    { field: "longitude", value: "-3.120" }
  ]);
  assert.equal(ok.changed, true);
  assert.equal(ok.moved, true);
  assert.equal(ok.feature.properties.code, "0042");
  assert.equal(typeof ok.feature.properties.code, "string");
  assert.equal(ok.feature.properties.name, "Haymarket West");
  assert.deepEqual(ok.feature.geometry.coordinates, [-3.12, 55.98]);
  // Original feature must remain untouched for cancel and undo safety.
  assert.equal(ds.features[1].properties.code, "008");
  assert.deepEqual(ds.features[1].geometry.coordinates, [-3.218, 55.946]);

  assert.throws(
    () => P.prepareRecordEdit(ds, 1, [{ field: "latitude", value: "91.2" }]),
    (err) => /WGS84 bounds/.test(err.message) && err.field === "latitude"
  );
  assert.throws(
    () => P.prepareRecordEdit(ds, 1, [{ field: "longitude", value: "-181" }]),
    (err) => /WGS84 bounds/.test(err.message) && err.field === "longitude"
  );
  assert.throws(
    () => P.prepareRecordEdit(ds, 1, [{ field: "latitude", value: "55.9abc" }]),
    (err) => /complete numeric/.test(err.message) && err.field === "latitude"
  );
  assert.throws(
    () => P.prepareRecordEdit(ds, 1, [{ field: "longitude", value: "" }]),
    (err) => /complete numeric/.test(err.message) && err.field === "longitude"
  );
});

test("BNG CSV edits validate grid bounds and convert to WGS84 for both easting/northing and x/y", async () => {
  const [bng] = await P.parseBytes("bng.csv", bytes("Asset,Easting,Northing\nCastle,325165,673490\n"));
  assert.deepEqual(bng.coordFields, { crs: "bng", x: "Easting", y: "Northing" });
  const ds = datasetFromParsed(bng);

  const moved = P.prepareRecordEdit(ds, 0, [
    { field: "Easting", value: "259010" },
    { field: "Northing", value: "665560" }
  ]);
  assert.equal(moved.moved, true);
  assert.equal(moved.feature.properties.Easting, "259010");
  assert.deepEqual(moved.feature.geometry.coordinates, P.bngToWgs84(259010, 665560));

  assert.throws(
    () => P.prepareRecordEdit(ds, 0, [{ field: "Easting", value: "900000" }]),
    (err) => /British National Grid/.test(err.message) && err.field === "Easting"
  );
  assert.throws(
    () => P.prepareRecordEdit(ds, 0, [{ field: "Northing", value: "-1" }]),
    (err) => /British National Grid/.test(err.message) && err.field === "Northing"
  );

  const [xy] = await P.parseBytes("xy.csv", bytes("name,x,y\nA,325165,673490\n"));
  assert.deepEqual(xy.coordFields, { crs: "bng", x: "x", y: "y" });
  const xyMoved = P.prepareRecordEdit(datasetFromParsed(xy), 0, [{ field: "x", value: "259010" }, { field: "y", value: "665560" }]);
  assert.deepEqual(xyMoved.feature.geometry.coordinates, P.bngToWgs84(259010, 665560));
});

test("GeoJSON edits preserve primitive types, keep nested values read-only and ignore coordinate-like attributes", async () => {
  const fc = {
    type: "FeatureCollection",
    features: [
      {
        type: "Feature",
        geometry: { type: "Point", coordinates: [-3.19, 55.95] },
        properties: { name: "Pump 1", grade: 2, active: true, latitude: "55.0", longitude: "-3.0", note: null, meta: { tag: "a" } }
      },
      {
        type: "Feature",
        geometry: { type: "Point", coordinates: [-3.2, 55.96] },
        properties: { name: "Pump 2", grade: null, active: false, latitude: "55.1", longitude: "-3.1", note: "ok" }
      }
    ]
  };
  const [parsed] = await P.parseBytes("pumps.geojson", bytes(JSON.stringify(fc)));
  assert.equal(parsed.sourceFormat, undefined);
  assert.equal(parsed.coordFields, undefined);
  const ds = datasetFromParsed(parsed);

  const edited = P.prepareRecordEdit(ds, 0, [
    { field: "grade", value: "5" },
    { field: "active", value: "false" },
    { field: "latitude", value: "not-a-coord" },
    { field: "note", value: "" }
  ]);
  assert.equal(edited.changed, true);
  assert.equal(edited.moved, false);
  assert.equal(edited.feature.properties.grade, 5);
  assert.equal(typeof edited.feature.properties.grade, "number");
  assert.equal(edited.feature.properties.active, false);
  assert.equal(typeof edited.feature.properties.active, "boolean");
  assert.equal(edited.feature.properties.latitude, "not-a-coord");
  assert.equal(edited.feature.properties.note, null);
  assert.deepEqual(edited.feature.properties.meta, { tag: "a" });
  assert.deepEqual(edited.feature.geometry.coordinates, [-3.19, 55.95]);

  // Blank clears a numeric field to null; inferred numeric field rejects text.
  const cleared = P.prepareRecordEdit(ds, 0, [{ field: "grade", value: "" }]);
  assert.equal(cleared.feature.properties.grade, null);
  const filledNullNum = P.prepareRecordEdit(ds, 1, [{ field: "grade", value: "4.5" }]);
  assert.equal(filledNullNum.feature.properties.grade, 4.5);
  assert.throws(
    () => P.prepareRecordEdit(ds, 0, [{ field: "grade", value: "five" }]),
    (err) => /finite number/.test(err.message) && err.field === "grade"
  );
  assert.throws(
    () => P.prepareRecordEdit(ds, 0, [{ field: "active", value: "maybe" }]),
    (err) => /true, false or blank/.test(err.message) && err.field === "active"
  );
  assert.throws(
    () => P.prepareRecordEdit(ds, 0, [{ field: "meta", value: "overwrite" }]),
    /cannot be edited directly/
  );
});

test("record edits reject unsafe field names and enforce size and budget limits", async () => {
  const [parsed] = await P.parseBytes("sites.csv", bytes("name,lat,lon\nA,55.9,-3.2\n"));
  const ds = datasetFromParsed(parsed);

  for (const unsafe of ["__proto__", "prototype", "constructor"]) {
    assert.throws(
      () => P.prepareRecordEdit(ds, 0, [{ field: unsafe, value: "x" }]),
      /unsafe property name/
    );
  }
  assert.throws(
    () => P.prepareRecordEdit(ds, 0, JSON.parse('{"__proto__":"x"}')),
    /unsafe property name/
  );
  assert.throws(
    () => P.prepareRecordEdit(ds, 0, [{ field: "name", value: "x".repeat(P.LIMITS.propertyString + 1) }]),
    /100,000 character limit/
  );
  assert.throws(
    () => P.prepareRecordEdit(ds, 0, [{ field: "name", value: "ok" }], [{ features: [], coordinateCount: 0, estimatedBytes: P.LIMITS.workspaceBytes }]),
    /Workspace memory budget exceeded/
  );
  const tooMany = Array.from({ length: P.LIMITS.propertiesPerFeature + 1 }, (_, i) => ({ field: "f" + i, value: "1" }));
  assert.throws(
    () => P.prepareRecordEdit(ds, 0, tooMany),
    /more than 500 properties/
  );
});

test("profiles preserve CSV coordinate mappings and ignore coordinate metadata on GeoJSON or invalid entries", async () => {
  const profile = {
    omamap: "profile",
    version: 1,
    view: { lat: 55.9, lng: -3.2, zoom: 11 },
    basemap: "none",
    datasets: [
      {
        name: "BNG Sites",
        sourceFormat: "csv",
        coordFields: { crs: "bng", x: "Easting", y: "Northing" },
        geojson: {
          type: "FeatureCollection",
          features: [{ type: "Feature", geometry: { type: "Point", coordinates: [-3.2, 55.95] }, properties: { Easting: "325165", Northing: "673490" } }]
        }
      },
      {
        name: "GeoJSON With Lat Attrs",
        geojson: {
          type: "FeatureCollection",
          features: [{ type: "Feature", geometry: { type: "Point", coordinates: [-3.2, 55.95] }, properties: { latitude: "55.95", longitude: "-3.2" } }]
        }
      },
      {
        name: "Tampered Non-CSV",
        sourceFormat: "geojson",
        coordFields: { crs: "wgs84", x: "longitude", y: "latitude" },
        geojson: {
          type: "FeatureCollection",
          features: [{ type: "Feature", geometry: { type: "Point", coordinates: [-3.2, 55.95] }, properties: { latitude: "55.95", longitude: "-3.2" } }]
        }
      },
      {
        name: "Tampered Polygon CSV",
        sourceFormat: "csv",
        coordFields: { crs: "wgs84", x: "longitude", y: "latitude" },
        geojson: {
          type: "FeatureCollection",
          features: [{
            type: "Feature",
            geometry: { type: "Polygon", coordinates: [[[-3.2, 55.9], [-3.1, 55.9], [-3.1, 56.0], [-3.2, 55.9]]] },
            properties: { latitude: "55.9", longitude: "-3.2" }
          }]
        }
      },
      {
        name: "Tampered Unsafe Coords",
        sourceFormat: "csv",
        coordFields: { crs: "wgs84", x: "__proto__", y: "latitude" },
        geojson: {
          type: "FeatureCollection",
          features: [{ type: "Feature", geometry: { type: "Point", coordinates: [-3.2, 55.95] }, properties: { latitude: "55.95" } }]
        }
      }
    ]
  };
  const parsed = await P.parseBytes("saved.omamap", bytes(JSON.stringify(profile)));
  assert.equal(parsed.datasets[0].sourceFormat, "csv");
  assert.deepEqual(parsed.datasets[0].coordFields, { crs: "bng", x: "Easting", y: "Northing" });
  assert.equal(parsed.datasets[1].sourceFormat, undefined);
  assert.equal(parsed.datasets[1].coordFields, undefined);
  assert.equal(parsed.datasets[2].sourceFormat, undefined);
  assert.equal(parsed.datasets[2].coordFields, undefined);
  assert.equal(parsed.datasets[3].sourceFormat, "csv");
  assert.equal(parsed.datasets[3].coordFields, undefined);
  assert.equal(parsed.datasets[4].coordFields, undefined);
});

test("Escape cancels an open table edit instead of clearing input text or selection", () => {
  let handler;
  let cancelled = 0;
  let cleared = 0;
  const context = vm.createContext({
    document: { addEventListener(name, fn) { if (name === "keydown") handler = fn; } },
    window: {},
    Event,
    Table: {
      isEditing: () => true,
      cancelEdit: () => { cancelled++; }
    }
  });
  vm.runInContext(fs.readFileSync(path.join(core, "app.js"), "utf8") + `
    clearSelection = function () { cleared++; };
    wireKeys();
  `, context);
  context.cleared = 0;
  const target = { tagName: "INPUT", type: "text", value: "draft", blur() { throw new Error("should not blur via filter path"); } };
  handler({ key: "Escape", target, preventDefault() {} });
  assert.equal(cancelled, 1);
  assert.equal(cleared, 0);
  assert.equal(target.value, "draft");
});

test("refreshColourBy preserves hidden legend categories by key after attribute edits", () => {
  const context = vm.createContext({
    STATE: {
      palette: ["#111111", "#222222", "#333333", "#444444"],
      themeColors: { green: "#00aa00", yellow: "#aaaa00", red: "#aa0000" },
      themeVersion: 1
    },
    isHex: (v) => /^#[0-9a-f]{6}$/i.test(v),
    cssVar: (n) => n,
    Intl, Map, Set, Uint16Array
  });
  vm.runInContext(fs.readFileSync(path.join(core, "style.js"), "utf8") + `
    this.S = { setColourBy, toggleLegendClass, refreshColourBy, isFeatureHiddenByClass };
  `, context);
  const ds = {
    features: [
      { properties: { status: "Alpha" } },
      { properties: { status: "Beta" } },
      { properties: { status: "Beta" } }
    ],
    style: { byField: null },
    classOf: null
  };
  context.S.setColourBy(ds, "status", "categories", false);
  // Beta has count 2 (class 0), Alpha has count 1 (class 1). Hide Alpha.
  assert.equal(ds.style.byField.classes[1].key, "alpha");
  context.S.toggleLegendClass(ds, 1, false);
  assert.equal(context.S.isFeatureHiddenByClass(ds, 0), true);
  // Edit row 1 from Beta to Alpha so Alpha now becomes class 0 (count 2).
  ds.features[1].properties.status = "Alpha";
  context.S.refreshColourBy(ds);
  assert.equal(ds.style.byField.classes[0].key, "alpha");
  assert.equal(context.S.isFeatureHiddenByClass(ds, 0), true, "Alpha stays hidden even after moving to class 0");
  assert.equal(context.S.isFeatureHiddenByClass(ds, 1), true, "newly edited Alpha row is also hidden");
  assert.equal(context.S.isFeatureHiddenByClass(ds, 2), false, "Beta remains visible");
});
