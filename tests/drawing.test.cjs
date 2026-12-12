"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { geometryFrom, verticesOf, layerProblem } = require("../core/drawing.js");
const { validateFeatureCollection } = require("../core/parse.js");

test("simple 2D shapes round-trip through the dataset validator in longitude, latitude order", () => {
  const vertices = [[-4, 56], [-3, 55], [-3, 56]];
  for (const [type, points] of [["Point", vertices.slice(0, 1)], ["LineString", vertices], ["Polygon", vertices]]) {
    const geometry = geometryFrom(type, points);
    const ds = validateFeatureCollection({ type: "FeatureCollection", features: [{ type: "Feature", geometry }] });
    assert.deepEqual(verticesOf(ds.features[0].geometry), points);
  }
  assert.equal(vertices.length, 3);
});

test("a reshaped polygon closes on the moved vertex, keeping the original ring intact", () => {
  const polygon = { type: "Polygon", coordinates: [[[1, 1], [3, 2], [2, 3], [1, 1]]] };
  const points = verticesOf(polygon);
  points[0] = [0, 0];
  const [ring] = geometryFrom("Polygon", points).coordinates;
  assert.deepEqual(ring, [[0, 0], [3, 2], [2, 3], [0, 0]]);
  assert.notEqual(ring[0], ring[3]);
  assert.deepEqual(polygon.coordinates[0][0], [1, 1]);
});

test("reject invalid counts, zero-length edges, invalid numbers and off-world coordinates", () => {
  assert.throws(() => geometryFrom("Point", []), /one point/);
  assert.throws(() => geometryFrom("Point", [[1, 2], [3, 4]]), /one point/);
  assert.throws(() => geometryFrom("LineString", [[0, 0]]), /at least 2/);
  assert.throws(() => geometryFrom("LineString", [[0, 0], [1, 1], [1, 1]]), /duplicate/);
  assert.throws(() => geometryFrom("Polygon", [[0, 0], [1, 1]]), /at least 3/);
  for (const point of [[Infinity, 0], [NaN, 0], [0, "1"], [181, 0], [0, -91]]) {
    assert.throws(() => geometryFrom("Point", [point]), /WGS84/);
  }
  assert.throws(() => geometryFrom("Point", [[1, 2, 3]]), /2D/);
});

test("reject flat, repeated, crossing and self-touching polygon edges but allow concavity", () => {
  for (const ring of [
    [[1, 1], [2, 2], [3, 3]],
    [[1, 1], [2, 2], [2, 1], [1, 1]],
    [[0, 0], [4, 4], [0, 4], [2, 0]],
    [[0, 0], [4, 0], [3, 4], [2, 0], [0, 4]],
    [[0, 0], [1, 2], [1, 2], [4, 2]]
  ]) assert.throws(() => geometryFrom("Polygon", ring), /area|closes|cross|duplicate/);
  const concave = [[0, 0], [4, 0], [4, 4], [2, 2], [0, 4]];
  assert.deepEqual(verticesOf(geometryFrom("Polygon", concave)), concave);
});

test("refuse lossy reshapes, unclosed rings and excessive handles", () => {
  const outer = [[0, 0], [5, 0], [0, 5], [0, 0]];
  assert.throws(() => verticesOf({ type: "Polygon", coordinates: [outer, [[1, 1], [2, 1], [1, 2], [1, 1]]] }), /holes/);
  assert.throws(() => verticesOf({ type: "Polygon", coordinates: [outer.slice(0, 3)] }), /closed/);
  for (const [type, coordinates] of [
    ["Point", [0, 1, 2]], ["LineString", [[0, 0], [2, 3, 4, 5]]],
    ["Polygon", [[[0, 0], [1, 0, 7], [1, 1], [0, 0]]]]
  ]) assert.throws(() => verticesOf({ type, coordinates }), /Z or M/);
  for (const type of ["MultiPoint", "MultiLineString", "MultiPolygon", "GeometryCollection"])
    assert.throws(() => verticesOf({ type }), /single/);
  assert.throws(() => verticesOf({ type: "LineString", coordinates: Array(1001).fill([0, 0]) }), /1000/);
});

test("protect CSV even when coordinate metadata is missing and refuse hidden targets", () => {
  assert.match(layerProblem({ visible: true, sourceFormat: "csv" }), /CSV/);
  assert.match(layerProblem({ visible: true, coordFields: { x: "x", y: "y" } }), /CSV/);
  assert.match(layerProblem({ visible: false }), /Show/);
  assert.equal(layerProblem({ visible: true }), "");
  assert.equal(layerProblem(null), "");
});
