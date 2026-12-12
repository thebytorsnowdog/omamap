#include "gpkg.h"

#include <QFile>
#include <QFileInfo>
#include <QJsonArray>
#include <QJsonDocument>
#include <QJsonObject>
#include <QTemporaryDir>
#include <sqlite3.h>

namespace {
void check(bool result, const QString &reason)
{
    if (!result) qFatal("%s", qPrintable(reason));
}

QByteArray read(const QString &path)
{
    QFile f(path);
    check(f.open(QIODevice::ReadOnly), f.errorString());
    return f.readAll();
}

void write(const QString &path, const QByteArray &data)
{
    QFile f(path);
    check(f.open(QIODevice::WriteOnly | QIODevice::NewOnly) && f.write(data) == data.size(), f.errorString());
}

// Change an independent in-memory copy to exercise the reader with layouts,
// metadata and geometry bytes the writer does not produce.
QByteArray changed(const QByteArray &image, const char *sql)
{
    sqlite3 *db = nullptr;
    check(sqlite3_open(":memory:", &db) == SQLITE_OK, "fixture database");
    auto *p = static_cast<unsigned char *>(sqlite3_malloc64(image.size()));
    check(p, "fixture allocation");
    memcpy(p, image.constData(), image.size());
    check(sqlite3_deserialize(db, "main", p, image.size(), image.size(),
                              SQLITE_DESERIALIZE_FREEONCLOSE | SQLITE_DESERIALIZE_RESIZEABLE) == SQLITE_OK, "fixture load");
    const int rc = sqlite3_exec(db, sql, nullptr, nullptr, nullptr);
    check(rc == SQLITE_OK, sqlite3_errmsg(db));
    sqlite3_int64 n;
    auto *data = sqlite3_serialize(db, "main", &n, 0);
    check(data && n > 0, "fixture serialisation");
    QByteArray result(reinterpret_cast<char *>(data), n);
    sqlite3_free(data);
    sqlite3_close(db);
    return result;
}

QJsonArray layers(const QByteArray &image)
{
    const auto data = QJsonDocument::fromJson(Gpkg::importLayers(image)).object();
    check(data.contains("layers") && !data.contains("error"), "Import failed: " + data.value("error").toString());
    return data.value("layers").toArray();
}

void rejected(const QByteArray &image, const QString &label)
{
    const auto data = QJsonDocument::fromJson(Gpkg::importLayers(image)).object();
    check(!data.contains("layers") && !data.value("error").toString().isEmpty(), "Expected complete rejection of " + label);
}
} // namespace

int main()
{
    QTemporaryDir dir("gpkg-XXXXXX");
    check(dir.isValid(), "temporary directory");
    const QString stage = dir.filePath("filtered.geojson"), path = dir.filePath("new.gpkg");
    const QByteArray source = R"json({"type":"FeatureCollection","features":[
      {"type":"Feature","id":42,"properties":{"fid":"Édimbourg","geom":-23,"a\"b":1.25,"ok":true,"empty":null},
       "geometry":{"type":"Point","coordinates":[-3.5,55.5]}},
      {"type":"Feature","id":43,"properties":{"fid":"O'Brien","geom":0,"a\"b":2,"ok":false,"empty":null},
       "geometry":{"type":"LineString","coordinates":[[1,2],[3,4]]}},
      {"type":"Feature","id":44,"properties":{},"geometry":{"type":"Polygon","coordinates":[
        [[0,0],[4,0],[4,4],[0,0]],[[2,1],[2,1.5],[3,1],[2,1]]]}},
      {"type":"Feature","id":45,"properties":{},"geometry":{"type":"MultiPoint","coordinates":[[2,3],[4,5]]}},
      {"type":"Feature","id":46,"properties":{},"geometry":{"type":"MultiLineString","coordinates":[[[0,1],[2,3]],[[2,1],[1,0]]]}},
      {"type":"Feature","id":47,"properties":{},"geometry":{"type":"MultiPolygon","coordinates":[[[[0,0],[1,0],[1,1],[0,0]]]]}}
    ]})json";
    write(stage, source);
    const auto error = Gpkg::saveNew(stage, path);
    check(error.isEmpty(), error);
    check(read(stage) == source, "staged source changed");
    const auto image = read(path);
    check(image.mid(68, 4) == "GPKG" && image.mid(60, 4).toHex() == "0000283c", "application ID or version");
    // Independent SQL checks include the exact little-endian header, WKB and doubles.
    changed(image, R"sql(
        CREATE TABLE assertions (ok INTEGER NOT NULL CHECK (ok=1));
        INSERT INTO assertions SELECT count(*)=3 FROM gpkg_spatial_ref_sys WHERE srs_id IN (-1,0,4326);
        INSERT INTO assertions SELECT count(*)=1 FROM gpkg_geometry_columns
            WHERE geometry_type_name='GEOMETRY' AND srs_id=4326 AND z=0 AND m=0;
        INSERT INTO assertions SELECT count(*)=1 FROM features WHERE _fid=42 AND fid='Édimbourg'
            AND geom=-23 AND ok=1 AND "a""b"=1.25 AND empty IS NULL
            AND _geom=X'47500001E610000001010000000000000000000CC00000000000C04B40';
        INSERT INTO assertions SELECT count(*)=0 FROM pragma_foreign_key_check;
        INSERT INTO assertions SELECT integrity_check='ok' FROM pragma_integrity_check;
    )sql");
    const auto result = layers(image);
    check(result.size() == 1, "one layer");
    const auto actual = result[0].toObject().value("features").toArray();
    const auto expected = QJsonDocument::fromJson(source).object().value("features").toArray();
    check(actual.size() == 6, "roundtrip feature count");
    for (int i = 0; i < actual.size(); ++i) {
        const auto a = actual[i].toObject(), e = expected[i].toObject();
        check(a.value("geometry") == e.value("geometry") && a.value("id") == e.value("id"), "geometry or ID mismatch");
        if (i < 2) check(a.value("properties") == e.value("properties"), "attribute type or value mismatch");
        else check(a.value("properties").toObject().value("fid").isNull(), "missing fields must become NULL");
    }

    // Second layer uses a big-endian XY envelope, big-endian Point and BNG.
    const auto multi = changed(image, R"sql(
        INSERT INTO gpkg_spatial_ref_sys VALUES ('BNG',27700,'EPSG',27700,'test',NULL);
        CREATE TABLE "OS points" (id INTEGER PRIMARY KEY, shape POINT, label TEXT);
        INSERT INTO gpkg_contents(table_name,data_type,srs_id) VALUES('OS points','features',27700);
        INSERT INTO gpkg_geometry_columns VALUES('OS points','shape','POINT',27700,0,0);
        INSERT INTO "OS points" VALUES(7,
          X'4750000200006C3441124F800000000041124F800000000041238800000000004123880000000000000000000141124F80000000004123880000000000',
          'Station');
    )sql");
    const auto both = layers(multi);
    check(both.size() == 2, "all layers must be separate");
    const auto bng = both[1].toObject();
    const auto station = bng.value("features").toArray().first().toObject();
    check(bng.value("name") == "OS points" && bng.value("crs").toObject().value("properties").toObject().value("name") == "EPSG:27700"
          && station.value("geometry").toObject().value("coordinates").toArray() == QJsonArray{300000,640000}
          && station.value("properties").toObject().value("label") == "Station", "BNG point or label mismatch");

    rejected({}, "empty input");
    rejected(image.left(100), "truncated database");
    rejected(changed(image, "PRAGMA application_id=0"), "plain SQLite");
    rejected(changed(multi, "UPDATE gpkg_spatial_ref_sys SET organization_coordsys_id=3857 WHERE srs_id=27700"), "unsupported second CRS");
    rejected(changed(multi, "DELETE FROM gpkg_geometry_columns WHERE srs_id=27700"), "missing second layer metadata");
    rejected(changed(multi, "UPDATE gpkg_contents SET data_type='tiles' WHERE srs_id=27700"), "mixed raster and vector");
    rejected(changed(image, "UPDATE gpkg_geometry_columns SET z=1"), "Z dimensions");
    rejected(changed(image, "UPDATE features SET _geom=X'47500001E61000000102000000FFFFFFFF'"), "huge WKB count");
    rejected(changed(image, "UPDATE features SET _geom=substr(_geom,1,20)"), "truncated WKB");
    rejected(changed(image, "UPDATE features SET _geom=CAST(_geom||X'00' AS BLOB)"), "trailing WKB bytes");
    rejected(changed(image, "UPDATE features SET _geom=X'47500001E61000000101000000000000000000F87F0000000000C04B40'"), "NaN");
    rejected(changed(image, "UPDATE features SET fid=X'01'"), "attribute BLOB");
    rejected(changed(image, "UPDATE features SET geom=9007199254740992"), "inexact integer");
    rejected(changed(image, "ALTER TABLE features ADD COLUMN constructor TEXT"), "unsafe property");
    rejected(changed(image, "ALTER TABLE features ADD COLUMN computed TEXT AS (printf('%d',geom))"), "generated property");
    rejected(changed(image, "ALTER TABLE features RENAME TO base; CREATE VIEW features AS SELECT * FROM base"), "view");
    rejected(changed(image, "DELETE FROM features"), "empty layer");

    const QString another = dir.filePath("another.geojson");
    write(another, source);
    check(!Gpkg::saveNew(another, path).isEmpty() && read(path) == image, "overwrote an existing package");
    const QString bad = dir.filePath("bad.geojson"), missing = dir.filePath("missing.gpkg");
    write(bad, QByteArray(source).replace("-3.5,55.5", "-3.5,55.5,10"));
    check(!Gpkg::saveNew(bad, missing).isEmpty() && !QFileInfo::exists(missing), "lossy 3D export");
    qInfo("GeoPackage roundtrip, independent WKB, layers, CRS, malformed inputs and no-clobber checks passed.");
}
