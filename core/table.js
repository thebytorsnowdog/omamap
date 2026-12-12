"use strict";
/* ---------------------------------------------------------------------------
   Attribute table: every row of one dataset, under the map. Rows are drawn
   on demand (virtual scrolling) so large datasets stay smooth. Selecting a
   row selects and zooms to the feature; selecting on the map highlights the
   row.
--------------------------------------------------------------------------- */

const ROW_HEIGHT = 26;
const TABLE_KEYS = { height: "omamap.tableHeight" };

function csvSafeText(value) {
  if (value === null || value === undefined) return "";
  if (typeof value === "number") return Number.isFinite(value) ? String(value) : "";
  const s = typeof value === "object" ? JSON.stringify(value) : String(value);
  if (/^[\t\r\n]*[=@]/.test(s)) return "'" + s;
  if (/^[\t\r\n]*[+-]/.test(s) && numericValue(s) === null) return "'" + s;
  return s;
}

function csvCell(value) {
  const s = csvSafeText(value);
  return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}

function hasCoordinateColumns(fields) {
  const normal = fields.map(function (f) { return String(f).toLowerCase().trim().replace(/[\s_-]+/g, ""); });
  const has = function (aliases) { return normal.some(function (n) { return aliases.indexOf(n) >= 0; }); };
  return (has(["lat", "latitude", "gpsy", "wgs84lat", "wgs84latitude"]) && has(["lon", "lng", "long", "longitude", "gpsx", "wgs84lon", "wgs84longitude"]))
    || (has(["easting", "eastings", "east", "bngeasting", "osgbeasting", "gridx"]) && has(["northing", "northings", "north", "bngnorthing", "osgbnorthing", "gridy"]))
    || (has(["x", "xcoord", "xcoordinate"]) && has(["y", "ycoord", "ycoordinate"]));
}

function exportFileName(dsName, ext) {
  const base = String(dsName || "export").replace(/[\x00-\x1f\x7f<>:"/\\|?*]+/g, " ").trim().slice(0, 120) || "export";
  return base + "." + ext;
}

function createChunkSink(mime, label) {
  const limit = typeof OmaParse !== "undefined" && OmaParse.LIMITS ? OmaParse.LIMITS.fileBytes : 100 * 1024 * 1024;
  const encoder = new TextEncoder(), chunks = [];
  let pending = "", bytes = 0;
  function flush() {
    if (!pending) return;
    const chunk = encoder.encode(pending);
    bytes += chunk.byteLength;
    if (bytes > limit) throw new Error(label + " exceeds the 100 MiB file limit. Narrow the filter before exporting.");
    chunks.push(chunk);
    pending = "";
  }
  return {
    append: function (text) { pending += text; if (pending.length >= 262144) flush(); },
    finish: function () { flush(); return new Blob(chunks, { type: mime }); }
  };
}

async function buildTableCsvBlob(ds, order) {
  const fields = datasetFields(ds).slice();
  const allPoints = order.length > 0 && order.every(function (i) {
    return ds.features[i].geometry && ds.features[i].geometry.type === "Point";
  });
  let coordCols = null;
  if (allPoints && !hasCoordinateColumns(fields)) {
    coordCols = [
      fields.indexOf("latitude") < 0 ? "latitude" : "wgs84_latitude",
      fields.indexOf("longitude") < 0 ? "longitude" : "wgs84_longitude"
    ];
  }
  const addGeomType = !fields.length && !coordCols;
  const header = fields.concat(coordCols || []).concat(addGeomType ? ["geometry_type"] : []);
  const sink = createChunkSink("text/csv;charset=utf-8", "CSV export");
  sink.append(header.map(csvCell).join(",") + "\r\n");
  let started = performance.now();
  for (let k = 0; k < order.length; k++) {
    const f = ds.features[order[k]], p = f.properties;
    const cells = new Array(header.length);
    for (let c = 0; c < fields.length; c++) cells[c] = csvCell(propOf(p, fields[c]));
    if (coordCols) {
      cells[fields.length] = csvCell(f.geometry.coordinates[1]);
      cells[fields.length + 1] = csvCell(f.geometry.coordinates[0]);
    } else if (addGeomType) {
      cells[0] = csvCell(f.geometry && f.geometry.type);
    }
    sink.append(cells.join(",") + "\r\n");
    if ((k & 255) === 0 && performance.now() - started >= 8) {
      await new Promise(function (resolve) { setTimeout(resolve, 0); });
      started = performance.now();
    }
  }
  return sink.finish();
}

async function buildTableGeoJsonBlob(ds, order) {
  const sink = createChunkSink("application/geo+json", "GeoJSON export");
  sink.append('{"type":"FeatureCollection","features":[');
  let started = performance.now();
  for (let k = 0; k < order.length; k++) {
    sink.append((k ? "," : "") + JSON.stringify(ds.features[order[k]]));
    if ((k & 255) === 0 && performance.now() - started >= 8) {
      await new Promise(function (resolve) { setTimeout(resolve, 0); });
      started = performance.now();
    }
  }
  sink.append("]}");
  return sink.finish();
}

const Table = {
  ds: null,
  order: null,        // feature indices after search / view filter / sort
  sort: null,         // { field, dir: 1 | -1 } or null
  query: "",
  inView: false,
  columns: [],        // [{ field, width }]
  selected: -1,       // feature index
  selectedVisible: false,
  checked: new Set(), // feature indices, independent of the map selection
  filtering: false,
  pendingReveal: false,
  frame: 0,
  revision: 0,
  rows: new Map(),    // drawn row elements by position in `order`
  drawn: null,        // { order, c0, c1 } the drawn rows were built for
  colEdges: null,     // header cell [left, right] in px, measured lazily
  pending: Promise.resolve(),
  searchTimer: 0,
  exporting: false,
  editing: null,      // { mode, ds, index, controls } while a form is open

  isEditing: function () { return !!this.editing; },

  canUndo: function () { return !!(this.ds && Array.isArray(this.ds.undoStack) && this.ds.undoStack.length); },

  bulkFields: function () {
    const pair = this.ds.coordFields;
    return datasetFields(this.ds).filter(f => f && (!pair || (f !== pair.x && f !== pair.y)));
  },

  setChecked: function (indices) {
    if (this.editing?.mode === "bulk") this.closeEdit(false);
    this.checked = indices;
    for (const row of this.rows.values()) {
      row.querySelector("input").checked = indices.has(Number(row.dataset.index));
    }
    this.syncActionButtons();
  },

  syncActionButtons: function () {
    const hasFields = !!(this.ds && datasetFields(this.ds).length);
    const canEdit = !!(this.ds && this.selected >= 0 && this.selected < this.ds.features.length && hasFields);
    const editBtn = el("tp-edit");
    editBtn.disabled = !canEdit;
    editBtn.title = !this.ds || this.selected < 0
      ? "Select a row to edit (E)"
      : (!hasFields ? "This dataset has no editable attributes" : "Edit selected row (E)");
    if (typeof editBtn.setAttribute === "function") editBtn.setAttribute("aria-expanded", String(this.editing?.mode === "edit"));
    const count = this.checked.size;
    const matches = this.filtering || !this.order ? 0 : this.order.length;
    el("tp-records").textContent = "Records" + (count ? " (" + count.toLocaleString() + ")" : "") + " ▴";
    el("tp-add").disabled = !(this.ds && this.ds.sourceFormat === "csv" && this.ds.coordFields);
    el("tp-add").title = "Add a row to CSV, TSV or TXT data with mapped coordinates";
    const last = this.ds && this.ds.features.length === 1;
    el("tp-delete").disabled = !!last || !matches || !this.selectedVisible;
    el("tp-delete").textContent = this.selectedVisible ? "Delete row #" + (this.selected + 1) : "Delete selected row";
    el("tp-delete-reason").textContent = last ? "Cannot delete the last row. Remove the dataset instead."
      : (!this.selectedVisible ? "Click a matching row to select it." : "");
    el("tp-all").disabled = !matches;
    el("tp-all").textContent = "Select all matches" + (matches ? " (" + matches.toLocaleString() + ")" : "");
    el("tp-clear").disabled = !count;
    el("tp-bulk").disabled = !matches || !count || !this.bulkFields().length;
    el("tp-bulk").textContent = "Bulk update (" + count.toLocaleString() + ")";
    if (this.editing?.mode === "bulk") el("tp-edit-apply").disabled = this.filtering;
    const undoBtn = el("tp-undo");
    const canUndo = this.canUndo();
    undoBtn.disabled = !canUndo;
    undoBtn.title = canUndo
      ? "Undo last edit (" + this.ds.undoStack.length + " available, Ctrl+Z)"
      : "Undo last record edit (Ctrl+Z)";
  },

  syncExportButtons: function () {
    const off = this.exporting || !this.order || !this.order.length;
    el("tp-export-csv").disabled = off;
    el("tp-export-geojson").disabled = off;
    this.syncActionButtons();
  },

  isOpen: function () { return !el("table-panel").hidden; },

  open: function (ds) {
    if (!ds) return;
    el("table-panel").hidden = false;
    if (this.ds !== ds) this.show(ds);
    else this.render();
    el("tp-scroll").focus({ preventScroll: true });
  },

  close: function () {
    this.revision++;
    cancelAnimationFrame(this.frame);
    this.closeEdit(false);
    this.resetSelection();
    el("table-panel").hidden = true;
    this.ds = null;
    this.order = null;
    this.columns = [];
    this.syncExportButtons();
    this.resetRows();
    el("tp-header").textContent = "";
    renderLayerList();
  },

  // Forget drawn rows; the next draw builds them again.
  resetRows: function () {
    this.rows = new Map();
    this.drawn = null;
    el("tp-body").textContent = "";
  },

  resetSelection: function () {
    clearTimeout(this.searchTimer);
    this.searchTimer = 0;
    this.checked.clear();
    this.selected = -1;
    this.selectedVisible = false;
    this.pendingReveal = false;
    el("tp-actions").hidePopover();
  },

  forget: function (ds) {
    if (this.last === ds) this.last = null;
    if (this.ds === ds) {
      this.revision++;
      cancelAnimationFrame(this.frame);
      this.closeEdit(false);
      this.resetSelection();
      this.ds = null; this.order = null; this.columns = [];
      this.syncExportButtons();
      this.resetRows();
      el("tp-header").textContent = "";
    }
    ds.rowText = null; ds.rowTextBytes = 0;
  },

  toggle: function () {
    if (this.isOpen()) { this.close(); return; }
    const hit = currentHit();
    const ds = hit ? hit.ds : (this.last && STATE.datasets.indexOf(this.last) >= 0 ? this.last : STATE.datasets[STATE.datasets.length - 1]);
    if (ds) this.open(ds);
  },

  show: function (ds) {
    this.closeEdit(false);
    this.resetSelection();
    this.ds = ds;
    this.order = null;
    this.last = ds;
    this.sort = null;
    this.query = "";
    this.syncExportButtons();
    el("tp-search").value = "";
    el("tp-scroll").scrollTop = 0;
    this.columns = this.measureColumns(ds);
    this.renderDatasetPicker();
    this.renderHeader();
    this.refilter();
    const hit = currentHit();
    if (hit && hit.ds === ds) this.reveal(hit.layer._omaIndex);
    renderLayerList();
  },

  // Column widths in ch from the header and a sample of values.
  measureColumns: function (ds) {
    const fields = datasetFields(ds);
    const n = Math.min(ds.features.length, 500);
    return fields.map(function (field) {
      let longest = field.length + 1;
      for (let i = 0; i < n; i++) {
        const v = propOf(ds.features[i].properties, field);
        const len = v === null || v === undefined ? 4 : (typeof v === "object" ? JSON.stringify(v).length : String(v).length);
        if (len > longest) longest = len;
      }
      return { field: field, width: Math.max(6, Math.min(40, longest + 3)) };   // + cell padding
    });
  },

  gridTemplate: function () {
    return "11ch " + this.columns.map(function (c) { return c.width + "ch"; }).join(" ");
  },

  renderDatasetPicker: function () {
    const sel = el("tp-dataset");
    sel.textContent = "";
    STATE.datasets.slice().reverse().forEach((ds) => {
      const o = document.createElement("option");
      o.value = ds.id; o.textContent = ds.name + " (" + ds.featureCount.toLocaleString() + ")";
      if (ds === this.ds) o.selected = true;
      sel.appendChild(o);
    });
  },

  renderHeader: function () {
    const head = el("tp-header");
    head.textContent = "";
    const template = this.gridTemplate();
    head.style.gridTemplateColumns = template;
    // Rows share the template through a custom property instead of each
    // carrying a copy of a string that can list a thousand columns.
    el("tp-body").style.setProperty("--tp-cols", template);
    this.colEdges = null;
    this.resetRows();
    const make = (label, field) => {
      const b = document.createElement("button");
      b.type = "button"; b.className = "tp-hcell";
      const active = this.sort && this.sort.field === field;
      b.textContent = label + (active ? (this.sort.dir > 0 ? " ▲" : " ▼") : "");
      b.title = field === null ? "Original order" : "Sort by " + label;
      b.addEventListener("click", () => this.toggleSort(field));
      head.appendChild(b);
    };
    make("#", null);
    this.columns.forEach(function (c) { make(c.field, c.field); });
  },

  toggleSort: function (field) {
    if (field === null) this.sort = null;
    else if (!this.sort || this.sort.field !== field) this.sort = { field: field, dir: 1 };
    else if (this.sort.dir === 1) this.sort.dir = -1;
    else this.sort = null;
    this.renderHeader();
    this.refilter();
  },

  rowText: function (i) {
    const ds = this.ds;
    if (!ds.rowText) ds.rowText = new Array(ds.features.length);
    let t = ds.rowText[i];
    if (t === undefined) {
      const p = ds.features[i].properties;
      t = Object.keys(p).map(function (k) { const v = p[k]; return v === null || v === undefined ? "" : (typeof v === "object" ? JSON.stringify(v) : String(v)); }).join("\u0001").toLowerCase();
      // Bound the extra text cache independently of dataset size.
      const bytes = (ds.rowTextBytes || 0) + t.length * 2;
      if (bytes <= 16 * 1024 * 1024) { ds.rowText[i] = t; ds.rowTextBytes = bytes; }
    }
    return t;
  },

  inViewTest: function () {
    const bounds = STATE.map.getBounds();
    return function (layer) {
      if (layer.getLatLng) return bounds.contains(layer.getLatLng());
      if (layer.getBounds) { const b = layer.getBounds(); return b.isValid() && bounds.intersects(b); }
      return true;
    };
  },

  refilter: function () {
    clearTimeout(this.searchTimer);
    this.searchTimer = 0;
    this.pending = this.computeOrder();
    return this.pending;
  },

  computeOrder: async function () {
    const revision = ++this.revision;
    const ds = this.ds;
    if (!ds) return;
    this.filtering = true;
    this.syncActionButtons();
    const q = this.query.trim().toLowerCase();
    const visible = this.inView ? this.inViewTest() : null;
    let order = [];
    let started = performance.now();
    const pause = async () => { await new Promise(r => setTimeout(r, 0)); started = performance.now(); };
    for (let i = 0; i < ds.features.length; i++) {
      if (i % 256 === 0 && performance.now() - started > 8) {
        await pause(); if (this.revision !== revision || this.ds !== ds) return;
      }
      if (typeof isFeatureHiddenByClass === "function" && isFeatureHiddenByClass(ds, i)) continue;
      if (q && this.rowText(i).indexOf(q) < 0) continue;
      if (visible && !visible(ds.layers[i])) continue;
      order.push(i);
    }
    if (this.sort) {
      const field = this.sort.field, dir = this.sort.dir;
      const feats = ds.features;
      let keyed = new Array(order.length);
      for (let k = 0; k < order.length; k++) {
        const i = order[k], v = propOf(feats[i].properties, field);
        keyed[k] = { i: i, n: numericValue(v), s: isMissing(v) ? null : (typeof v === "object" ? JSON.stringify(v) : String(v)) };
        if (k % 256 === 0 && performance.now() - started > 8) {
          await pause(); if (this.revision !== revision || this.ds !== ds) return;
        }
      }
      const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });
      const compare = function (a, b) {
        if (a.s === null || b.s === null) return a.s === b.s ? a.i - b.i : (a.s === null ? 1 : -1);   // missing last
        if (a.n !== null && b.n !== null) return (a.n - b.n) * dir || a.i - b.i;
        return collator.compare(a.s, b.s) * dir || a.i - b.i;
      };
      // Native sort on small runs is faster than a full JavaScript merge
      // sort, while bounded runs and cooperative merging keep it responsive.
      const runSize = 2048;
      for (let lo = 0; lo < keyed.length; lo += runSize) {
        const run = keyed.slice(lo, lo + runSize).sort(compare);
        for (let i = 0; i < run.length; i++) keyed[lo+i] = run[i];
        if (performance.now() - started > 8) {
          await pause(); if (this.revision !== revision || this.ds !== ds) return;
        }
      }
      let scratch = new Array(keyed.length);
      for (let width = runSize; width < keyed.length; width *= 2) {
        for (let lo = 0; lo < keyed.length; lo += width * 2) {
          const mid = Math.min(lo + width, keyed.length), hi = Math.min(lo + width * 2, keyed.length);
          let a = lo, b = mid;
          for (let k = lo; k < hi; k++) {
            scratch[k] = b >= hi || (a < mid && compare(keyed[a], keyed[b]) <= 0) ? keyed[a++] : keyed[b++];
            if (k % 1024 === 0 && performance.now() - started > 8) {
              await pause(); if (this.revision !== revision || this.ds !== ds) return;
            }
          }
        }
        const previous = keyed; keyed = scratch; scratch = previous;
      }
      order = keyed.map(function (k) { return k.i; });
    }
    if (this.revision !== revision || this.ds !== ds) return;
    this.order = order;
    this.filtering = false;
    this.selectedVisible = this.selected >= 0 && order.includes(this.selected);
    if (this.checked.size) {
      const kept = new Set();
      for (const i of order) if (this.checked.has(i)) kept.add(i);
      if (kept.size !== this.checked.size) this.setChecked(kept);
    }
    this.syncExportButtons();
    const count = el("tp-count");
    count.textContent = order.length === ds.features.length
      ? plural(order.length, "row")
      : order.length.toLocaleString() + " of " + plural(ds.features.length, "row");
    el("tp-body").style.height = (order.length * ROW_HEIGHT) + "px";
    el("tp-body").style.width = el("tp-header").scrollWidth + "px";
    if (this.pendingReveal) this.reveal(this.selected);
    else this.render();
  },

  render: function () {
    cancelAnimationFrame(this.frame);
    this.frame = requestAnimationFrame(() => this.draw());
  },

  // Header cell edges in px, read once per header (one layout).
  measureEdges: function () {
    const cells = el("tp-header").children, edges = new Array(Math.max(0, cells.length - 1));
    for (let k = 1; k < cells.length; k++) edges[k - 1] = [cells[k].offsetLeft, cells[k].offsetLeft + cells[k].offsetWidth];
    this.colEdges = edges;
  },

  // Columns overlapping the horizontal viewport, with one either side.
  visibleColumns: function (left, width) {
    if (!this.colEdges || this.colEdges.length !== this.columns.length) this.measureEdges();
    const e = this.colEdges, n = e.length;
    if (!n) return [0, -1];
    if (!e[n - 1][1]) return [0, n - 1];   // not laid out (hidden): draw every column
    let lo = 0, hi = n - 1;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (e[mid][1] <= left) lo = mid + 1; else hi = mid; }
    let c1 = lo;
    while (c1 < n - 1 && e[c1 + 1][0] < left + width) c1++;
    return [Math.max(0, lo - 1), Math.min(n - 1, c1 + 1)];
  },

  makeRow: function (pos, c0, c1) {
    const i = this.order[pos];
    const p = this.ds.features[i].properties;
    const row = document.createElement("div");
    row.className = "tp-row" + (i === this.selected ? " selected" : "") + (pos % 2 ? " odd" : "");
    row.style.top = (pos * ROW_HEIGHT) + "px";
    row.dataset.index = i;
    const num = document.createElement("span"); num.className = "tp-cell tp-num"; num.textContent = String(i + 1);
    const check = document.createElement("input");
    check.type = "checkbox";
    check.checked = this.checked.has(i);
    check.setAttribute("aria-label", "Check row " + (i + 1) + " for bulk update");
    check.addEventListener("change", () => {
      if (this.filtering || this.order[pos] !== i) { check.checked = this.checked.has(i); return; }
      if (this.editing?.mode === "bulk") this.closeEdit(false);
      if (check.checked) this.checked.add(i);
      else this.checked.delete(i);
      this.syncActionButtons();
    });
    num.prepend(check);
    row.appendChild(num);
    for (let k = c0; k <= c1; k++) {
      const v = propOf(p, this.columns[k].field);
      const cell = document.createElement("span");
      cell.className = v === null || v === undefined ? "tp-cell nullish" : "tp-cell";
      // Off-screen columns to the left are not drawn: place the first one.
      if (k === c0 && c0 > 0) cell.style.gridColumn = String(k + 2);
      const text = v === null ? "null" : v === undefined ? "" : typeof v === "object" ? JSON.stringify(v) : String(v);
      cell.textContent = text;
      cell.title = text;
      row.appendChild(cell);
    }
    return row;
  },

  /* Only rows and columns in view are drawn. Scrolling keeps the rows that
     stay in view and adds or removes the ones at the edges; the full set is
     rebuilt only when the row order or the visible columns change. */
  draw: function () {
    const ds = this.ds;
    if (!ds || !this.order) return;
    const scroll = el("tp-scroll");
    const body = el("tp-body");
    const top = Math.max(0, scroll.scrollTop - el("tp-header").offsetHeight);
    const first = Math.max(0, Math.floor(top / ROW_HEIGHT) - 10);
    const last = Math.min(this.order.length, first + Math.ceil(scroll.clientHeight / ROW_HEIGHT) + 20);
    const cols = this.visibleColumns(scroll.scrollLeft, scroll.clientWidth);
    const c0 = cols[0], c1 = cols[1];
    const d = this.drawn;
    if (!d || d.order !== this.order || d.c0 !== c0 || d.c1 !== c1) {
      this.rows = new Map();
      body.textContent = "";
      this.drawn = { order: this.order, c0: c0, c1: c1 };
    }
    let lowest = Infinity;
    for (const [pos, row] of this.rows) {
      if (pos < first || pos >= last) { row.remove(); this.rows.delete(pos); }
      else {
        if (pos < lowest) lowest = pos;
        row.classList.toggle("selected", Number(row.dataset.index) === this.selected);
      }
    }
    const before = document.createDocumentFragment(), after = document.createDocumentFragment();
    for (let pos = first; pos < last; pos++) {
      if (this.rows.has(pos)) continue;
      const row = this.makeRow(pos, c0, c1);
      this.rows.set(pos, row);
      (pos < lowest ? before : after).appendChild(row);
    }
    // Keep document order = visual order.
    if (before.firstChild) body.insertBefore(before, body.firstChild);
    if (after.firstChild) body.appendChild(after);
  },

  // Column widths are in ch, so a font change moves the edges.
  onThemeChanged: function () {
    this.colEdges = null;
    if (this.isOpen()) { this.resetRows(); this.render(); }
  },

  // Select the feature for a row and show it on the map.
  choose: function (index, zoom) {
    const ds = this.ds;
    if (!ds) return;
    if (this.editing && (this.editing.ds !== ds || this.editing.index !== index)) this.closeEdit(false);
    if (!ds.visible) toggleVisible(ds.id);
    clearHighlight();
    STATE.hits = [{ ds: ds, layer: ds.layers[index] }];
    STATE.hitIndex = 0;
    showSelection();
    if (zoom) zoomToSelection();
    else panToSelection();
  },

  // Highlight and scroll to a feature's row (after a map selection).
  reveal: function (index) {
    this.selected = index;
    // Opening a large table can yield before its first order is available.
    // Keep the request until filtering completes so the selected row is visible.
    this.pendingReveal = !this.order;
    const pos = this.order ? this.order.indexOf(index) : -1;
    this.selectedVisible = pos >= 0;
    if (pos >= 0) {
      const scroll = el("tp-scroll");
      const head = el("tp-header").offsetHeight;
      const y = pos * ROW_HEIGHT + head;
      if (y < scroll.scrollTop + head || y + ROW_HEIGHT > scroll.scrollTop + scroll.clientHeight) {
        scroll.scrollTop = Math.max(0, y - head - scroll.clientHeight / 3);
      }
    }
    this.syncActionButtons();
    this.render();
  },

  onSelection: function () {
    if (!this.isOpen()) return;
    const hit = currentHit();
    if (!hit) { this.closeEdit(false); this.selected = -1; this.selectedVisible = false; this.syncActionButtons(); this.render(); return; }
    if (this.editing && this.editing.index !== hit.layer._omaIndex) this.closeEdit(false);
    if (hit.ds !== this.ds) this.show(hit.ds);
    this.reveal(hit.layer._omaIndex);
  },

  fieldTag: function (ds, field, kind) {
    if (ds.sourceFormat === "csv" && ds.coordFields) {
      if (field === ds.coordFields.x) return ds.coordFields.crs === "bng" ? "BNG easting" : "WGS84 lon";
      if (field === ds.coordFields.y) return ds.coordFields.crs === "bng" ? "BNG northing" : "WGS84 lat";
      return "";
    }
    if (kind === "readonly") return "read-only";
    if (kind === "number" || kind === "boolean") return kind;
    return "";
  },

  closeEdit: function (restoreFocus) {
    const wasEditing = !!this.editing;
    this.editing = null;
    const box = el("tp-editor");
    box.hidden = true;
    box.textContent = "";
    this.syncActionButtons();
    if (wasEditing && restoreFocus) {
      const target = el("tp-scroll");
      if (target && typeof target.focus === "function") target.focus({ preventScroll: true });
    }
  },

  cancelEdit: function () {
    if (!this.editing) return;
    this.closeEdit(true);
    if (typeof setStatus === "function") setStatus("Edit cancelled.");
  },

  deleteSelected: function () {
    const ds = this.ds, index = this.selected;
    if (!ds || this.filtering || !this.selectedVisible || ds.features.length === 1) return;
    if (!window.confirm("Delete row #" + (index + 1) + " from “" + ds.name + "”?\n\nOnly this row will be deleted.")) return;
    try {
      deleteDatasetRecord(ds, index);
      setStatus("Deleted row #" + (index + 1) + " from " + ds.name + ". Undo with Ctrl+Z.");
    } catch (err) {
      toast("Could not delete row", OmaParse.safeMessage(err), "err");
    }
  },

  startEdit: function (index, mode = "edit") {
    const ds = this.ds;
    if (!ds) return;
    const bulk = mode === "bulk", adding = mode === "add";
    const rowIndex = mode === "edit" ? (Number.isInteger(index) ? index : this.selected) : null;
    if (mode === "edit" && (rowIndex < 0 || rowIndex >= ds.features.length)) return;
    if (adding && (ds.sourceFormat !== "csv" || !ds.coordFields)) return;
    if (bulk && (this.filtering || !this.checked.size)) return;
    const fields = bulk ? this.bulkFields() : datasetFields(ds);
    if (!fields.length) return;
    if (mode === "edit" && this.selected !== rowIndex) this.choose(rowIndex, false);

    const box = el("tp-editor");
    box.textContent = "";
    const form = document.createElement("form");
    form.className = "tp-edit-form";
    form.id = "tp-edit-form";
    form.noValidate = true;

    const bar = document.createElement("div");
    bar.className = "tp-edit-bar";
    const title = document.createElement("span");
    title.className = "tp-edit-title";
    title.textContent = bulk ? "Bulk update" : adding ? "Add row" : "Editing row #" + (rowIndex + 1);
    const cancelBtn = document.createElement("button");
    cancelBtn.type = "button";
    cancelBtn.className = "btn subtle";
    cancelBtn.id = "tp-edit-cancel";
    cancelBtn.textContent = "Cancel";
    cancelBtn.addEventListener("click", () => this.cancelEdit());
    const applyBtn = document.createElement("button");
    applyBtn.type = "submit";
    applyBtn.className = "btn tp-edit-apply";
    applyBtn.id = "tp-edit-apply";
    applyBtn.textContent = bulk ? "Apply to " + plural(this.checked.size, "row") : adding ? "Add row" : "Apply";
    bar.appendChild(title);
    bar.appendChild(cancelBtn);
    bar.appendChild(applyBtn);
    form.appendChild(bar);

    const note = document.createElement("span");
    note.className = "tp-edit-note";
    note.textContent = bulk ? "Leave the value blank to clear the attribute. Nested values are read-only."
      : "Save a profile or export filtered rows to keep edits.";
    form.appendChild(note);

    const errBox = document.createElement("div");
    errBox.className = "tp-edit-error";
    errBox.id = "tp-edit-error";
    errBox.setAttribute("role", "alert");
    errBox.hidden = true;
    form.appendChild(errBox);

    const grid = document.createElement("div");
    grid.className = "tp-edit-grid";
    const props = rowIndex === null ? {} : ds.features[rowIndex].properties;
    const controls = new Map();
    let firstFocusable = null;

    if (bulk) {
      const picker = document.createElement("select");
      const input = document.createElement("input");
      input.type = "text";
      input.autocomplete = "off";
      for (const field of fields) picker.add(new Option(field, field));
      for (const [key, label, control] of [["field", "Attribute", picker], ["value", "New value", input]]) {
        const wrap = document.createElement("label");
        wrap.className = "tp-edit-field";
        wrap.textContent = label;
        control.id = "tp-bulk-" + key;
        wrap.appendChild(control);
        grid.appendChild(wrap);
        controls.set(key, control);
      }
      firstFocusable = picker;
    } else fields.forEach((field, idx) => {
      const hasOwn = Object.prototype.hasOwnProperty.call(props, field);
      const val = hasOwn ? props[field] : undefined;
      const kind = typeof OmaParse !== "undefined" && OmaParse.inferFieldKind
        ? OmaParse.inferFieldKind(ds.features, field, val, ds.sourceFormat)
        : "string";
      const wrap = document.createElement("div");
      wrap.className = "tp-edit-field";
      const labelRow = document.createElement("div");
      labelRow.className = "tp-edit-label";
      const id = "tp-edit-field-" + idx;
      const label = document.createElement("label");
      label.setAttribute("for", id);
      label.textContent = field;
      label.title = field;
      labelRow.appendChild(label);
      const tag = this.fieldTag(ds, field, kind);
      if (tag) {
        const tagEl = document.createElement("span");
        tagEl.className = "tp-edit-tag";
        tagEl.textContent = tag;
        labelRow.appendChild(tagEl);
      }
      wrap.appendChild(labelRow);

      let control;
      if (kind === "boolean") {
        control = document.createElement("select");
        control.id = id;
        control.dataset.field = field;
        [
          { value: "", label: "(blank)" },
          { value: "true", label: "true" },
          { value: "false", label: "false" }
        ].forEach(function (opt) {
          const o = document.createElement("option");
          o.value = opt.value;
          o.textContent = opt.label;
          control.appendChild(o);
        });
        const initial = val === true ? "true" : (val === false ? "false" : "");
        control.value = initial;
        control.dataset.initial = initial;
      } else if (kind === "readonly") {
        control = document.createElement("input");
        control.type = "text";
        control.id = id;
        control.dataset.field = field;
        control.disabled = true;
        control.readOnly = true;
        control.value = val === undefined ? "" : JSON.stringify(val);
        control.dataset.initial = control.value;
        control.title = "Nested values are read-only";
      } else {
        const initial = val === null || val === undefined ? "" : String(val);
        const multiline = /[\r\n]/.test(initial);
        control = document.createElement(multiline ? "textarea" : "input");
        if (!multiline) control.type = "text";
        control.id = id;
        control.dataset.field = field;
        control.autocomplete = "off";
        control.spellcheck = false;
        control.value = initial;
        // Textareas normalise CRLF to LF. Leave the source untouched until the user edits it.
        control.dataset.initial = control.value;
        if (val === null) control.placeholder = "null";
        else if (val === undefined && !adding) control.placeholder = "missing";
      }
      if (!control.disabled && !firstFocusable) firstFocusable = control;
      controls.set(field, control);
      wrap.appendChild(control);
      grid.appendChild(wrap);
    });

    form.appendChild(grid);
    form.addEventListener("submit", (e) => { e.preventDefault(); this.applyEdit(); });
    box.appendChild(form);
    box.hidden = false;
    this.editing = { ds, mode, index: rowIndex, controls };
    this.syncActionButtons();
    if (firstFocusable && typeof firstFocusable.focus === "function") firstFocusable.focus();
  },

  applyEdit: function () {
    const ed = this.editing;
    if (!ed || ed.ds !== this.ds) { this.closeEdit(false); return; }
    const errBox = el("tp-edit-error");
    errBox.hidden = true;
    errBox.textContent = "";
    const edits = [];
    for (const [field, control] of ed.controls) {
      if (typeof control.removeAttribute === "function") control.removeAttribute("aria-invalid");
      if (control.disabled) continue;
      if (ed.mode === "edit" && control.value !== control.dataset.initial) edits.push({ field: field, value: control.value });
    }
    let message;
    try {
      if (ed.mode === "add") {
        const values = Object.fromEntries(Array.from(ed.controls, ([field, control]) => [field, control.value]));
        const index = addDatasetRecord(ed.ds, values);
        message = "Added row #" + (index + 1) + " to " + ed.ds.name + ".";
      } else if (ed.mode === "bulk") {
        if (this.filtering || !this.checked.size) return;
        const count = bulkUpdateDatasetRecords(ed.ds, this.checked, ed.controls.get("field").value, ed.controls.get("value").value);
        message = "Updated " + plural(count, "row") + " in " + ed.ds.name + ".";
        if (!count) this.setChecked(new Set());
      } else {
        const result = editDatasetRecord(ed.ds, ed.index, edits);
        message = result.changed
          ? "Updated row #" + (ed.index + 1) + " in " + ed.ds.name + (result.moved ? " and moved point." : ".")
          : "No changes to row #" + (ed.index + 1) + ".";
      }
    } catch (err) {
      const msg = typeof OmaParse !== "undefined" && OmaParse.safeMessage ? OmaParse.safeMessage(err) : String(err && err.message || err);
      errBox.textContent = msg;
      errBox.hidden = false;
      const bad = ed.controls.get(ed.mode === "bulk" ? "value" : err.field);
      if (bad) {
        if (typeof bad.setAttribute === "function") bad.setAttribute("aria-invalid", "true");
        if (typeof bad.focus === "function") bad.focus();
      }
      return;
    }
    this.closeEdit(true);
    setStatus(message + " Save a profile or export to keep edits.");
  },

  undoEdit: function () {
    if (!this.ds || !this.canUndo()) return;
    if (this.editing) this.closeEdit(false);
    let undone;
    try {
      undone = undoDatasetEdit(this.ds);
    } catch (err) {
      const msg = typeof OmaParse !== "undefined" && OmaParse.safeMessage ? OmaParse.safeMessage(err) : String(err && err.message || err);
      if (typeof toast === "function") toast("Could not undo", msg, "err");
      return;
    }
    if (undone && typeof setStatus === "function") {
      setStatus("Undid " + (undone.kind === "bulk" ? "bulk update" : "change to row #" + (undone.index + 1)) + " in " + this.ds.name + ".");
    }
  },

  onDatasetEdited: function (ds, index) {
    if (!this.isOpen() || this.ds !== ds) return;
    this.checked.clear();
    this.order = null;
    this.closeEdit(true);
    this.renderDatasetPicker();
    this.columns = this.measureColumns(ds);
    this.renderHeader();
    this.pendingReveal = this.selected >= 0 && this.selected === index;
    this.syncActionButtons();
    this.refilter();
  },

  onDatasetsChanged: function () {
    if (!this.isOpen()) return;
    if (!this.ds || STATE.datasets.indexOf(this.ds) < 0) {
      if (STATE.datasets.length) this.show(STATE.datasets[STATE.datasets.length - 1]);
      else this.close();
      return;
    }
    this.renderDatasetPicker();
  },

  step: function (delta) {
    if (!this.order || !this.order.length) return;
    let pos = this.order.indexOf(this.selected);
    pos = pos < 0 ? 0 : Math.max(0, Math.min(this.order.length - 1, pos + delta));
    this.choose(this.order[pos], false);
  },

  exportRows: async function (format) {
    if (this.exporting) return;
    this.exporting = true;
    this.syncExportButtons();
    const ds = this.ds;
    const ext = format === "geojson" ? "geojson" : "csv";
    let blob, filename, snapshot;
    try {
      let pending;
      do {
        pending = this.searchTimer ? this.refilter() : this.pending;
        await pending;
      } while (this.ds === ds && (this.searchTimer || this.pending !== pending));
      if (this.ds !== ds) return;
      if (!ds || !this.order || !this.order.length) {
        toast("Nothing to export", "No rows match the current filter.", "warn");
        return;
      }
      snapshot = this.order.slice();
      filename = exportFileName(ds.name, ext);
      blob = ext === "geojson" ? await buildTableGeoJsonBlob(ds, snapshot) : await buildTableCsvBlob(ds, snapshot);
    } catch (e) {
      const msg = typeof OmaParse !== "undefined" && OmaParse.safeMessage ? OmaParse.safeMessage(e) : String(e && e.message || e);
      toast("Could not export", msg, "err");
      return;
    } finally {
      this.exporting = false;
      this.syncExportButtons();
    }
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(function () { URL.revokeObjectURL(a.href); }, 60000);
    if (!STATE.host) {
      toast("Exported " + plural(snapshot.length, "row"), filename, "ok");
      setStatus("Exported " + plural(snapshot.length, "row") + " to " + filename + ".");
    }
  },

  wire: function () {
    const saved = Number(storageGet(TABLE_KEYS.height));
    if (saved >= 120) el("table-panel").style.height = saved + "px";
    el("tp-close").addEventListener("click", () => this.close());
    el("tp-edit").addEventListener("click", () => this.startEdit());
    const actions = el("tp-actions");
    actions.addEventListener("beforetoggle", (e) => {
      if (e.newState !== "open") return;
      const rect = el("tp-records").getBoundingClientRect();
      actions.style.right = Math.max(4, window.innerWidth - rect.right) + "px";
      actions.style.bottom = Math.max(4, window.innerHeight - rect.top + 4) + "px";
      actions.style.maxHeight = Math.max(80, rect.top - 8) + "px";
    });
    el("tp-add").addEventListener("click", () => { actions.hidePopover(); this.startEdit(null, "add"); });
    el("tp-delete").addEventListener("click", () => { actions.hidePopover(); this.deleteSelected(); });
    el("tp-all").addEventListener("click", () => this.setChecked(new Set(this.order)));
    el("tp-clear").addEventListener("click", () => this.setChecked(new Set()));
    el("tp-bulk").addEventListener("click", () => { actions.hidePopover(); this.startEdit(null, "bulk"); });
    el("tp-undo").addEventListener("click", () => this.undoEdit());
    el("tp-export-csv").addEventListener("click", () => this.exportRows("csv"));
    el("tp-export-geojson").addEventListener("click", () => this.exportRows("geojson"));
    el("tp-dataset").addEventListener("change", (e) => { const ds = findDs(e.target.value); if (ds) this.show(ds); });
    el("tp-search").addEventListener("input", (e) => {
      this.query = e.target.value;
      // Invalidate an older search immediately, including the debounce gap.
      this.revision++;
      this.filtering = true;
      this.syncActionButtons();
      clearTimeout(this.searchTimer);
      this.searchTimer = setTimeout(() => this.refilter(), 120);
    });
    el("tp-inview").addEventListener("change", (e) => { this.inView = e.target.checked; this.refilter(); });
    STATE.map.on("moveend", () => { if (this.isOpen() && this.inView) this.refilter(); });
    el("tp-scroll").addEventListener("scroll", () => this.render(), { passive: true });
    el("tp-body").addEventListener("click", (e) => {
      if (e.target.type === "checkbox") return;
      const row = e.target.closest(".tp-row");
      if (row) this.choose(Number(row.dataset.index), false);
    });
    el("tp-body").addEventListener("dblclick", (e) => {
      if (e.target.type === "checkbox") return;
      const row = e.target.closest(".tp-row");
      if (row) this.choose(Number(row.dataset.index), true);
    });
    el("tp-scroll").addEventListener("keydown", (e) => {
      const page = Math.max(1, Math.floor(el("tp-scroll").clientHeight / ROW_HEIGHT) - 2);
      if (e.key === "ArrowDown") { e.preventDefault(); this.step(1); }
      else if (e.key === "ArrowUp") { e.preventDefault(); this.step(-1); }
      else if (e.key === "PageDown") { e.preventDefault(); this.step(page); }
      else if (e.key === "PageUp") { e.preventDefault(); this.step(-page); }
      else if (e.key === "Enter") { e.preventDefault(); zoomToSelection(); }
      else if ((e.key === "e" || e.key === "E" || e.key === "F2") && this.selected >= 0) { e.preventDefault(); this.startEdit(this.selected); }
    });
    new ResizeObserver(() => { this.colEdges = null; this.render(); }).observe(el("tp-scroll"));

    // Drag the top edge to resize.
    const handle = el("tp-resize");
    handle.addEventListener("pointerdown", (e) => {
      e.preventDefault();
      handle.setPointerCapture(e.pointerId);
      const panel = el("table-panel");
      const startY = e.clientY, startH = panel.offsetHeight;
      const max = el("center").offsetHeight - 120;
      const move = (ev) => { panel.style.height = Math.max(120, Math.min(max, startH + startY - ev.clientY)) + "px"; };
      const up = () => {
        handle.removeEventListener("pointermove", move);
        handle.removeEventListener("pointerup", up);
        storageSet(TABLE_KEYS.height, String(panel.offsetHeight));
      };
      handle.addEventListener("pointermove", move);
      handle.addEventListener("pointerup", up);
    });
  }
};
