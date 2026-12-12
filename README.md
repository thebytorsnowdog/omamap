# OmaMap

View and edit spatial data on Omarchy. Open a local GeoPackage, GeoJSON, KML, GPX, CSV or shapefile, inspect features on the map, update records in the table or draw a new layer. Save the workspace as a profile or export a dataset.

OmaMap follows your Omarchy colours and uses your configured UI font. The basemap starts at **None**. Choose a basemap to load its tiles and remember that choice.

## Install

### Arch / Omarchy

Build and install from a checkout as your normal user:

```sh
sudo pacman -Syu --needed base-devel git cmake qt6-base qt6-webengine sqlite nodejs
git clone https://github.com/thebytorsnowdog/omamap.git
cd omamap/packaging/arch
makepkg -si
omamap
```

Building requires Qt 6.8+, SQLite 3.38+ with its development headers, CMake 3.21+ and a C++17 compiler. `makepkg` builds the checkout, runs the Node and native unit tests, and installs the desktop launcher, icon and file associations. The browser libraries are bundled in `core/vendor/`, so the build needs no npm install.

To update, run `git pull` in the clone and `makepkg -si` again from `packaging/arch`. To uninstall, run `sudo pacman -R omamap`. For a build without installation or UI development on another Linux distribution, see [Develop](#develop).

## Use

```sh
omamap                                   # open the viewer
omamap sites.geojson roads.zip walk.gpx    # open several datasets
omamap --new-window work.omamap           # open a separate workspace
omamap -- "sites with spaces.geojson"     # quote paths; -- ends option parsing
```

Running `omamap file` again sends the file to the open window. You can also drag files onto the window or press <kbd>O</kbd>.

### Try a small dataset

Save this as `stations.csv`, then run `omamap stations.csv` (or drop it onto the window):

```csv
name,latitude,longitude,status
Waverley,55.952,-3.189,In service
Haymarket,55.946,-3.218,Planned
```

Click a station to inspect it. Open ◐ on the dataset and choose **Colour by → status** to get a themed legend, or press <kbd>T</kbd> to search and sort its table. Select **None** in the basemap bar if you want to view only your data without tile requests. Press <kbd>Ctrl+S</kbd> to save this workspace, then reopen the resulting `.omamap` file.

GeoJSON uses **longitude, latitude** order. For example, save this as `station.geojson`:

```json
{
  "type": "Feature",
  "properties": { "name": "Waverley" },
  "geometry": { "type": "Point", "coordinates": [-3.189, 55.952] }
}
```

### Profiles

**Save** (<kbd>Ctrl+S</kbd>) writes a `.omamap` profile with every open dataset, including its edited records, CSV coordinate mappings, style, visibility, stacking order and warnings, plus the map view. Open it from the app, the file manager or `omamap work.omamap`. If datasets are already open, OmaMap asks before replacing them. The basemap is controlled by your local preference for every workspace. If you are upgrading from a release that could remember a basemap from a profile, choose your preferred basemap again.

A profile contains a full copy of the data, so share it with the same care as the data itself. Profiles exported from WIMP (`.sdv-profile.json`) open too.

Profiles are limited to 100 MiB so every completed export fits the reopening limit. Oversized exports show an error before writing a file; save smaller workspaces in that case. Replacing an existing profile uses a completed temporary download and an atomic replacement, preserving the previous file if saving fails.

| Key | Action |
|---|---|
| <kbd>O</kbd> | Open files or a profile |
| <kbd>Ctrl+S</kbd> | Save a profile |
| <kbd>1</kbd>–<kbd>6</kbd>, <kbd>B</kbd> / <kbd>Shift+B</kbd> | Choose / cycle basemap |
| <kbd>F</kbd> | Fit all datasets |
| click | Select the feature under the cursor |
| <kbd>[</kbd> <kbd>]</kbd> | Step through stacked features at the clicked spot |
| <kbd>Z</kbd> | Zoom to the selected feature |
| <kbd>T</kbd> | Open / close the attribute table |
| <kbd>E</kbd> / <kbd>F2</kbd> | Edit the selected row in the attribute table |
| <kbd>Ctrl+Z</kbd> | Remove the last vertex while drawing a new feature, or undo the last change in the open table |
| <kbd>L</kbd> | Collapse / expand the legend |
| <kbd>/</kbd> | Filter the selected feature's attributes |
| <kbd>Esc</kbd> | Cancel a drawing or record edit, leave the filter box or clear the selection |

Clicking a feature opens its attributes in a panel that floats over the right side of the map, so the map itself never resizes or redraws. Close it with × or <kbd>Esc</kbd>, or by clicking an empty spot on the map. Zooming to a feature, fitting datasets and selecting a table row all keep the feature in the part of the map the panel doesn't cover. While the panel is open, the legend moves beside it (or is hidden when the map is too narrow for both).

### Styling datasets

Each dataset gets a colour from your theme. The ◐ button on a dataset opens its style settings: colour, opacity, line or outline width, point size and outline (same as fill, light, dark or none).

**Colour by** colours features by one of their fields, and a legend appears on the map:

- **Each value:** one colour per distinct value (up to 24; the rest are grouped as "Other"). Fields whose values all have an obvious meaning use your theme's green, yellow and red. Examples: Yes/No, Completed/Pending/Overdue, In service/Out of service/Planned. Small numeric codes, such as condition grades 1–5, use an ordered colour ramp.
- **Number ranges:** up to five ranges, each holding a similar number of features, for continuous numbers such as risk scores or lengths. The ramp can be reversed.

Empty values are counted separately as "Missing". Class colours follow your theme, so they change when you switch theme.

Click any legend row to hide or show that class on the map, in click hit-testing and in the attribute table. Alt-click or double-click a legend row to isolate that class (and again, or **All**, to restore every class). Saved `.omamap` profiles preserve hidden legend classes.

### Attribute table

Click ▦ beside a dataset or press <kbd>T</kbd>. Drag the top edge to resize the table. Click a heading to sort, reverse or clear the sort. Search across all fields or tick **In view only**. Click a row to select its feature, use ↑ and ↓ to step through rows, or double-click to zoom.

- **Edit** changes the selected row. Choose **Apply** or **Cancel**. Editing a mapped coordinate moves the point. CSV cells keep their text, including leading zeros. Nested values are read-only.
- **Records → Add row** works on CSV, TSV and TXT with mapped coordinates. Enter both latitude and longitude or both British National Grid coordinates, then click **Add row**.
- To delete one record, click its row, choose **Records → Delete row** and confirm the row number. Ticks have no effect on deletion. To remove the last row, remove the dataset.
- To change several records, tick their boxes or choose **Records → Select all matches**. Choose **Records → Bulk update**, pick one field, enter a value and check the count before applying. Leave the value blank to clear it. Edit mapped coordinates one row at a time. If any value is invalid, the whole update is cancelled.

Filtering drops ticks from rows that no longer match. **Records → Clear checks** removes all ticks. **Undo** (<kbd>Ctrl+Z</kbd>) in the open table reverses up to 50 changes per dataset, including additions, deletions and reshapes. A bulk update counts as one change. Undo history lasts for the session.

### Draw or reshape a feature

1. Under **Draw in**, choose **New drawing layer** or a visible layer. For CSV, TSV and TXT, use the table instead.
2. Choose **Point**, **Line** or **Polygon** and click the map to place vertices. Place one point, at least two vertices for a line or at least three for a polygon. **Undo vertex** (<kbd>Ctrl+Z</kbd>) removes the last one.
3. Drag a handle or focus it and use the arrow keys to move it. **Finish** saves the shape in the workspace and closes polygons automatically. **Cancel** (<kbd>Esc</kbd>) discards the draft.

To move an existing point or change a shape, select it on the map and choose **Reshape**. Move the existing handles, then choose **Finish**. Reshaping keeps the attributes and vertex count. To discard the first feature of a new drawing layer after finishing, remove that layer.

Drawing and reshaping support single 2D features with up to 1,000 vertices. Multipart shapes, holes and Z or M values are excluded. Avoid consecutive duplicate vertices. Polygons need a non-zero area and their non-adjacent edges must neither cross nor touch.

### Keep or export changes

Editing leaves the source files unchanged. Press <kbd>Ctrl+S</kbd> to keep all layers in a profile. To export one dataset, choose **CSV** or **GeoJSON** in its table. Exports follow the current sort and filters. Ticks only control bulk updates. Clear the search, **In view only** and legend filters to export every row.

CSV adds latitude and longitude for points without coordinate fields and protects text that could be read as a spreadsheet formula. Use GeoJSON or GeoPackage to keep line and polygon geometry.

### GeoPackage

GeoPackage support is local to the desktop app. Press <kbd>O</kbd>, drop a `.gpkg` file onto the window or run `omamap sites.gpkg`. Each feature layer opens as a separate dataset. Close any app writing to the file first. Use a standalone copy with write-ahead logging (WAL) disabled and no `-wal`, `-shm` or `-journal` files.

To export, open the dataset's table and click **GeoJSON**. In the save dialogue's file type chooser, select **GeoPackage, new file only (\*.gpkg)** and give it a new name. OmaMap writes the matching rows to one WGS84 layer called `features`. It cannot append to or overwrite a GeoPackage. Choose a destination that supports hard links.

- Open non-empty vector layers in WGS84 (EPSG:4326) or British National Grid (EPSG:27700). Each needs an integer primary key and one geometry column. Points, lines, polygons and their multipart forms must be 2D. Tiles, empty geometries, geometry collections and binary attributes are unsupported.
- For export, use one consistent type per field (text, number or boolean, with nulls allowed). Field names must be unique even when ignoring case. Feature IDs must be unique safe integers on every row or absent throughout. When every feature has a safe integer ID, OmaMap assigns each new drawing an unused positive ID and keeps the existing IDs.
- OmaMap limits the package and its JSON representation to 32 MiB each. Across up to 50 layers, the limits are 100,000 features, 500,000 coordinate pairs and 1 million attribute cells, with up to 500 attribute fields per layer.

### Formats

- **[GeoPackage](#geopackage)** (`.gpkg`) in the desktop app only.
- **GeoJSON** (`.geojson`, `.json`) in WGS84 longitude/latitude.
- **KML**, **KMZ** and **GPX**, also inside a ZIP alongside other layers.
- **CSV**, **TSV** or delimited **TXT** with latitude/longitude columns (`lat`/`lon`, `latitude`/`longitude`), or British National Grid easting/northing (`easting`/`northing`, or `x`/`y` holding grid values). Cells stay as text; coordinates must be complete numeric values, and headers must be unique and non-empty.
- **Shapefiles**, either zipped or as loose `.shp` + `.dbf` (+ `.prj`, `.cpg`) files dropped together. A `.prj` file is used to reproject to WGS84. A ZIP with several layers opens as one dataset per layer. A blank numeric cell is kept as a missing value, and the dataset says how many were read that way.

British National Grid data (EPSG:27700) is converted to WGS84 automatically, to within about 5 m (the same 7-parameter method PROJ uses without grid files). That covers easting/northing CSV, GeoJSON that declares EPSG:27700 (as older QGIS exports do), and shapefiles with a BNG `.prj`. CSV and GeoJSON conversions are noted in the dataset list.

Open loose shapefile companions together with the same filename stem, or open the `.shp` through the desktop file picker, file manager or `omamap parcels.shp` to discover regular `.dbf`, `.prj` and `.cpg` siblings in the same directory. Select linked companions explicitly. If multiple siblings match the same component, select the intended component explicitly. Without `.prj`, coordinates are assumed to be WGS84 and a warning appears. A ZIP keeps the parts together when sharing the data. Convert other projected GeoJSON to WGS84 before opening it. Displayed lengths and areas use spherical approximations, and elevation is not included in length calculations.

Imports are validated before anything reaches the map. Malformed geometry, unsafe property names, ZIP bombs, inconsistent archives and shapefile headers that don't fit their file are rejected with a reason. Most parsing runs in a background worker. KML and GPX need the page's XML parser, so conversion yields in short slices; initial XML parsing and final validation can still pause the window before Cancel takes effect.

Limits: 100 files per import, including automatically discovered companions, 100 MiB per file, 50 MiB per ZIP (250 MiB expanded, at most 50 layers and 1,000,000 features across them), 500,000 features, 5 million coordinates, 1,000 attribute names and 500 attributes per feature per dataset, 10 million values per CSV or shapefile table, and about 200 MiB of attribute data per dataset (attribute names count once per dataset, so a 200,000 × 20 CSV fits comfortably), 50 datasets.

The whole workspace is also limited to 1 million features, 10 million coordinates, and 512 MiB of estimated data and rendering structures. This estimate is an admission budget, not a limit on the process's actual memory use. The table's search-text cache is limited to 16 MiB per dataset.

Large single-point layers use the GPU (WebGL) when available; small layers and layers without an available WebGL context use a 2D canvas. Lines, polygons and MultiPoint geometries use Leaflet's canvas renderer. In a dataset of 2,000 or more non-Point features, any line or polygon no more than 3 pixels across at the current zoom is drawn as a small solid rectangle. Zoom in and every shape is drawn in full. Smaller datasets and the selected feature are always drawn in full. Performance depends on geometry complexity and available memory, not just feature count.

Single-point features keep the fast renderer in mixed datasets too. GPU point positions stay in reusable buffers during navigation, and a spatial index narrows click selection to nearby candidates. File imports build layers in batches; Cancel also stops that stage.

## What leaves your machine

Your data files never leave your machine. Only basemap tiles are fetched over the network:

| Basemap | Provider |
|---|---|
| Streets | OpenStreetMap ([tile policy](https://operations.osmfoundation.org/policies/tiles/)) |
| Light, Dark | Esri World Light/Dark Gray Canvas |
| Topo | OpenTopoMap |
| Satellite | Esri World Imagery |
| None | Nothing is requested |

Tile requests reveal the area you are viewing to that provider. The window can't contact any other host. A Content Security Policy in the page and a request filter in the host both enforce this. Tile requests identify themselves as `OmaMap/<version> (+https://github.com/thebytorsnowdog/omamap)` and do not send the page address.

Viewed tiles are kept in an ordinary HTTP cache (`~/.cache/omamap`, up to 512 MiB) that follows each provider's caching headers. OmaMap never downloads areas in bulk or ahead of time. The last map view and basemap choice are remembered in `~/.local/share/omamap`, the folder you last saved a profile to in `~/.config/omamap`, and recently opened files (for the bar widget) in `~/.local/state/omamap/recent.json`, readable only by you.

There is no telemetry, crash reporting or update check. Links in your data (`http`/`https` only) open in your browser when you click them.

See [SECURITY.md](SECURITY.md) for the threat model, what OmaMap defends against, its known limits, and how to report a vulnerability. The 29 October 2026 audit is [docs/AUDIT.md](docs/AUDIT.md). The 3 October 2026 review is [docs/SECURITY-REVIEW.md](docs/SECURITY-REVIEW.md).

### Map data terms

None of the basemaps needs an API key. That convenience comes with conditions set by each provider, which apply to you as the user:

- **OpenStreetMap** (Streets) is a volunteer-run service. Follow its [tile usage policy](https://operations.osmfoundation.org/policies/tiles/): normal interactive viewing only, with no bulk or offline downloading.
- **Esri** (Light, Dark, Satellite) is free for **non-commercial use** with attribution, under [Esri's terms](https://www.esri.com/en-us/legal/terms/web-site-service). For work or commercial use, use the Streets or Topo maps or a provider you have a licence for.
- **OpenTopoMap** (Topo) is CC-BY-SA and meant for light use.

Attribution for the active basemap is always shown on the map.

## Omarchy bar widget

The repository is also an Omarchy shell plugin. It adds a map icon to the bar: left-click opens OmaMap, and right-click lists your recent profiles and files.

```sh
omarchy plugin add https://github.com/thebytorsnowdog/omamap.git --enable
```

The widget only launches the app, so install OmaMap first. Recent files are read from `~/.local/state/omamap/recent.json`; set `maxItems` in the widget's settings to change how many are listed.

### Optional: a key binding

Add to `~/.config/hypr/bindings.lua` (`SUPER + SHIFT + M` is already Music in Omarchy, so pick a free chord):

```lua
o.bind("SUPER + ALT + M", "OmaMap", "omamap")
```

OmaMap's window class is `omamap`.

## Develop

For the architecture, data flow, configuration and known limits, see [docs/OVERVIEW.md](docs/OVERVIEW.md).

```text
core/      web app: index.html, app.js (map, datasets, inspector), batchcanvas.js (large-layer drawing),
           parse.js (validation and parsing), parse-worker.js, vendor/
host/      Qt 6 WebEngine shell: omamap:// scheme, theme watcher, single instance,
           profile save dialog, recent files
omarchy-plugin/  bar widget (manifest.json at the repository root)
packaging/ desktop entry, MIME types, icon, PKGBUILD
tests/     parser tests (Node), browser tests (Playwright), host smoke test
```

Use **Node.js 24 LTS** and npm for development tooling. ESLint's supported Node ranges are `^20.19.0`, `^22.13.0` or `>=24`. The native build needs the Qt/CMake/compiler prerequisites above; browser tests also need a system Chromium executable. `playwright-core` does not download a browser. Python 3 is needed for the optional development server and advisory check.

Run from the repository root:

```sh
npm ci --ignore-scripts                        # exact locked tooling
npm run lint
npm test                                       # Node unit/regression tests
CHROMIUM=/usr/bin/chromium npm run test:browser # real browser flows and hostile inputs

cmake -S host -B build -DCMAKE_BUILD_TYPE=Release
cmake --build build --parallel 2
ctest --test-dir build --output-on-failure
./build/omamap --new-window station.geojson     # serves this checkout's core/
```

Browser tests start their own local servers, stub external tile requests, and write fixtures/screenshots under ignored `tests/output/`. Set `CHROMIUM` to another executable path if needed. They must run before the native smoke suite, which consumes their generated fixtures:

```sh
QT_QPA_PLATFORM=xcb LIBGL_ALWAYS_SOFTWARE=1 \
  xvfb-run -a dbus-run-session -- tests/host-smoke.sh
```

The smoke suite additionally needs Xvfb, `xauth`, D-Bus, Mesa, `jq` and a usable font. On Arch these are `xorg-server-xvfb xorg-xauth dbus mesa jq ttf-dejavu`. Run the desktop app as a normal user with the WebEngine sandbox enabled. CI uses a disposable root container and has a separate sandbox exception for that container.

For quick web UI work, run `npm run serve` and open <http://127.0.0.1:8765>. There is no frontend build step or backend service. This mode uses fallback colours and browser downloads; native theme watching, file sharing, save dialogs and request filtering require the Qt app.

Every pull request runs lint and unit tests on Node 24, followed by browser tests, the native build/CTest and host smoke tests in Arch through [CI](.github/workflows/ci.yml). Failed integration runs upload diagnostics. Optional `node tests/bench.cjs` and `node tests/perf.cjs` report performance; `python3 scripts/check-vendor-advisories.py` performs an online check of the vendored runtime libraries. That advisory check also runs weekly and on relevant dependency PRs. `npm audit` covers the development lockfile only.

`OMAMAP_DEBUG=1` prints page console messages and app-scheme requests; add `QT_FORCE_STDERR_LOGGING=1` when stderr is not a terminal. `OMAMAP_CORE_DIR` and `OMAMAP_THEME_DIR` override where the web core and theme are read from. `OMAMAP_INSTANCE=name` uses a separate single-instance channel. Packages should configure with `-DOMAMAP_DEV_CORE=OFF` so the installed binary never reads `core/` from the build tree.

### Origins

The parsing and validation code comes from WIMP, a browser GIS viewer whose import paths went through a security review. That's why its ZIP, XML, CSV and GeoJSON checks are stricter than usual.

## Licence

MIT. Bundled libraries: Leaflet (BSD-2-Clause), shpjs and its bundled proj4 (MIT), fflate (MIT), PapaParse (MIT), @tmcw/togeojson (BSD-2-Clause). Their licence texts are in `core/vendor/licences/`.
