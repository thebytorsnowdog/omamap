"use strict";

// A draft owns only Leaflet handles and a preview. The first polygon handle
// represents both ends of the closed GeoJSON ring.
const Drawing = (function () {
  const minimum = { Point: 1, LineString: 2, Polygon: 3 };
  // Bound DOM markers and the pairwise polygon edge check on imported data.
  const maxVertices = 1000;
  let draft = null;

  function same(a, b) { return a[0] === b[0] && a[1] === b[1]; }

  function checkPositions(vertices) {
    if (vertices.length > maxVertices) throw new Error("Drawing supports up to " + maxVertices + " vertices.");
    for (const p of vertices) {
      if (!Array.isArray(p) || p.length !== 2) throw new Error("Choose a 2D feature without Z or M values.");
      if (!p.every(Number.isFinite) || Math.abs(p[0]) > 180 || Math.abs(p[1]) > 90)
        throw new Error("Keep vertices within WGS84 longitude and latitude bounds.");
    }
  }

  function verticesOf(geometry) {
    if (!geometry || !Object.hasOwn(minimum, geometry.type))
      throw new Error("Select a single point, line or polygon to reshape.");
    const c = geometry.coordinates;
    if (geometry.type === "Polygon") {
      if (c.length !== 1) throw new Error("Choose a polygon without holes.");
      const ring = c[0];
      if (ring.length < 4 || !same(ring[0], ring[ring.length - 1])) throw new Error("Choose a closed polygon.");
      checkPositions([ring[ring.length - 1]]);
      if (ring.length > maxVertices + 1) throw new Error("Drawing supports up to " + maxVertices + " vertices.");
    }
    const vertices = geometry.type === "Point" ? [c] : geometry.type === "Polygon" ? c[0].slice(0, -1) : c;
    checkPositions(vertices);
    return vertices;
  }

  function cross(a, b, c) {
    return (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
  }

  function intersects(a, b, c, d) {
    for (let k = 0; k < 2; k++) {
      if (Math.max(a[k], b[k]) < Math.min(c[k], d[k]) || Math.max(c[k], d[k]) < Math.min(a[k], b[k])) return false;
    }
    return cross(a, b, c) * cross(a, b, d) <= 0 && cross(c, d, a) * cross(c, d, b) <= 0;
  }

  function geometryFrom(type, vertices) {
    if (!Object.hasOwn(minimum, type)) throw new Error("Unsupported geometry.");
    checkPositions(vertices);
    const n = vertices.length;
    if (type === "Point") {
      if (n !== 1) throw new Error("Place one point.");
      return { type, coordinates: vertices[0] };
    }
    if (n < minimum[type]) throw new Error("Place at least " + minimum[type] + " vertices.");
    for (let i = 1; i < n; i++) {
      if (same(vertices[i - 1], vertices[i])) throw new Error("Move or undo duplicate adjacent vertices.");
    }
    if (type === "LineString") return { type, coordinates: vertices };

    if (same(vertices[0], vertices[n - 1])) throw new Error("Undo the last vertex. Finish closes the polygon.");
    let area = 0;
    for (let i = 0; i < n; i++) {
      const a = vertices[i], b = vertices[(i + 1) % n];
      area += cross(vertices[0], a, b);
      for (let j = i + 2; j < n; j++) {
        if (i === 0 && j === n - 1) continue; // neighbouring edges share an endpoint
        if (intersects(a, b, vertices[j], vertices[(j + 1) % n]))
          throw new Error("Move vertices so polygon edges do not cross or touch.");
      }
    }
    if (!area) throw new Error("A polygon needs non-zero area.");
    return { type, coordinates: [vertices.concat([vertices[0].slice()])] };
  }

  function layerProblem(ds) {
    if (ds && (ds.sourceFormat === "csv" || ds.coordFields))
      return "Edit CSV coordinates in the table. Choose another layer to draw.";
    if (ds && !ds.visible) return "Show this layer or choose another.";
    return "";
  }

  function blocked() {
    if (!el("loading").hidden) return "Wait for loading to finish.";
    if (Table.isEditing()) return "Finish or cancel the record edit first.";
    return "";
  }

  // Dataset updates replace the feature array. Never apply an old index to
  // the replacement, even when its length and the selected row look the same.
  function current() {
    const { ds, features, hit, index } = draft;
    return !blocked() && currentHit() === hit && (!ds ||
      (findDs(ds.id) === ds && ds.features === features && !layerProblem(ds) &&
       (index === null || (ds.layers[index] === hit.layer && !isFeatureHiddenByClass(ds, index)))));
  }

  function hint(text) { el("draw-hint").textContent = text; }

  function tools() {
    const ds = findDs(el("draw-layer").value);
    const hit = currentHit();
    const problem = blocked() || layerProblem(ds);
    for (const button of document.querySelectorAll("[data-draw]")) button.disabled = !!problem;
    let reason = problem;
    if (!reason && (!hit || hit.ds !== ds)) reason = "Select a feature to reshape it.";
    if (!reason) {
      try { verticesOf(hit.layer.feature.geometry); }
      catch (error) { reason = error.message; }
    }
    el("draw-reshape").disabled = !!reason;
    hint(reason || "Reshape selected feature #" + (hit.layer._omaIndex + 1) + ".");
  }

  function refresh() {
    if (draft) {
      if (current()) return;
      stop();
      toast("Drawing cancelled", "The layer, selection or editing context changed.", "warn");
      return;
    }
    const picker = el("draw-layer");
    const hit = currentHit();
    const ds = hit ? hit.ds : Table.ds || STATE.datasets.findLast(d => d.visible);
    picker.replaceChildren(new Option("New drawing layer", ""));
    for (const layer of STATE.datasets) picker.add(new Option(layer.name, layer.id));
    picker.value = ds ? ds.id : "";
    tools();
  }

  function preview() {
    const { markers, path, type, index } = draft;
    if (path) path.setLatLngs(markers.map(marker => marker.getLatLng()));
    el("draw-undo").disabled = !markers.length;
    el("draw-finish").disabled = markers.length < minimum[type];
    if (index !== null) hint("Drag vertices to reshape #" + (index + 1) + ".");
    else if (type === "Point") hint(markers.length ? "Drag the point or finish." : "Click the map to place a point.");
    else hint((type === "Polygon" ? "Polygon" : "Line") + " · " + markers.length + " placed. Click to add or drag to move.");
  }

  function addHandle(latlng) {
    const markers = draft.markers;
    if (markers.length >= maxVertices) { hint("Limit reached. Finish or undo a vertex."); return; }
    const title = "Vertex " + (markers.length + 1) + ". Drag or use arrow keys to move.";
    const marker = L.marker(latlng, {
      title, draggable: true, bubblingMouseEvents: false,
      icon: L.divIcon({ className: "draw-vertex", iconSize: [16, 16] })
    }).addTo(STATE.map);
    markers.push(marker);
    marker.on("move", preview);
    const handle = marker.getElement();
    handle.setAttribute("aria-label", title);
    handle.addEventListener("keydown", function (e) {
      const shift = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[e.key];
      if (!shift) return;
      e.preventDefault();
      e.stopPropagation();
      const point = STATE.map.latLngToLayerPoint(marker.getLatLng());
      marker.setLatLng(STATE.map.layerPointToLatLng(point.add(shift)));
    });
  }

  function start(type) {
    const ds = findDs(el("draw-layer").value);
    const hit = currentHit();
    if (draft || blocked() || layerProblem(ds)) return;
    let vertices = [], index = null;
    if (!type) {
      if (!hit || hit.ds !== ds) return;
      const geometry = hit.layer.feature.geometry;
      try { vertices = verticesOf(geometry); }
      catch (error) { hint(error.message); return; }
      index = hit.layer._omaIndex;
      type = geometry.type;
    }
    const map = STATE.map;
    const style = { interactive: false, color: cssVar("--accent"), dashArray: "6 4", weight: 3 };
    const path = type === "Point" ? null : (type === "Polygon" ? L.polygon([], style) : L.polyline([], style)).addTo(map);
    draft = { ds, features: ds && ds.features, hit, index, type, markers: [], path, doubleClick: map.doubleClickZoom.enabled() };
    map.doubleClickZoom.disable();
    el("map").classList.add("drawing");
    el("draw-layer").disabled = true;
    el("draw-tools").hidden = true;
    el("draw-actions").hidden = false;
    el("draw-undo").hidden = index !== null;
    for (const [lng, lat] of vertices) addHandle([lat, lng]);
    preview();
    el("draw-cancel").focus();
  }

  function stop() {
    const old = draft;
    draft = null;
    for (const marker of old.markers) marker.off("move", preview).remove();
    if (old.path) old.path.remove();
    if (old.doubleClick) STATE.map.doubleClickZoom.enable();
    el("map").classList.remove("drawing");
    el("draw-layer").disabled = false;
    el("draw-tools").hidden = false;
    el("draw-actions").hidden = true;
    refresh();
    el("draw-layer").focus({ preventScroll: true });
  }

  function finish() {
    if (!current()) return refresh();
    let { ds, index, type, markers } = draft;
    try {
      const geometry = geometryFrom(type, markers.map(marker => {
        const p = marker.getLatLng();
        return [p.lng, p.lat];
      }));
      if (ds) {
        index = window.commitGeometryEdit(ds, index, geometry);
      } else {
        // Empty collections are invalid. Attach the first feature atomically
        // via the normal validation, workspace budget and rendering path.
        let name = "Drawing", n = 1;
        while (STATE.datasets.some(layer => layer.name === name)) name = "Drawing " + (++n);
        ds = addDataset({ name, geojson: { type: "FeatureCollection",
          features: [{ type: "Feature", properties: {}, geometry }] } });
        index = 0;
        Table.onDatasetsChanged();
        renderLegend();
      }
    } catch (error) {
      hint(error.message);
      return;
    }
    stop();
    clearHighlight();
    STATE.hits = [{ ds, layer: ds.layers[index] }];
    STATE.hitIndex = 0;
    if (isFeatureHiddenByClass(ds, index)) clearSelection();
    else showSelection();
  }

  function undo() {
    if (draft.index !== null || !draft.markers.length) return;
    draft.markers.pop().remove();
    preview();
  }

  function mapClick(e) {
    if (!draft) return false;
    if (!current()) { refresh(); return true; }
    if (draft.index === null && (draft.type !== "Point" || !draft.markers.length)) {
      addHandle(e.latlng);
      preview();
    }
    return true;
  }

  function keyDown(e) {
    if (!draft) return false;
    if (e.key === "Escape") stop();
    else if ((e.ctrlKey || e.metaKey) && !isTyping(e) && e.key.toLowerCase() === "z") undo();
    else return false;
    e.preventDefault();
    return true;
  }

  function wire() {
    for (const button of document.querySelectorAll("[data-draw]"))
      button.addEventListener("click", () => start(button.dataset.draw));
    el("draw-layer").addEventListener("change", tools);
    el("draw-reshape").addEventListener("click", () => start());
    el("draw-finish").addEventListener("click", finish);
    el("draw-cancel").addEventListener("click", stop);
    el("draw-undo").addEventListener("click", undo);
    // Selection, visibility and dataset changes all rebuild the layer list.
    const changes = new MutationObserver(refresh);
    changes.observe(el("layer-list"), { childList: true });
    for (const id of ["tp-editor", "loading"]) changes.observe(el(id), { attributeFilter: ["hidden"] });
    refresh();
  }

  return { wire, mapClick, keyDown, geometryFrom, verticesOf, layerProblem };
})();

if (typeof module !== "undefined") module.exports = Drawing;
