#include "gpkg.h"

#include <QDataStream>
#include <QFile>
#include <QFileInfo>
#include <QJsonArray>
#include <QJsonDocument>
#include <QJsonObject>
#include <QSet>
#include <QtEndian>
#include <sqlite3.h>
#include <unistd.h>
#include <cmath>
#include <algorithm>
#include <QMap>
#include <memory>

namespace {
constexpr int MaxFeatures = 100000;
constexpr int MaxPositions = 500000;
constexpr int MaxFields = 500;
constexpr int MaxCells = 1000000;
constexpr int MaxRowBytes = 8 * 1024 * 1024;
constexpr qint64 SafeInteger = 9007199254740991LL;

void require(bool valid, const QString &message)
{
    if (!valid) throw message;
}

QString identifier(QString name)
{
    require(!name.trimmed().isEmpty() && name.size() <= 255 && name.isValidUtf16()
            && name != "__proto__" && name != "constructor" && name != "prototype",
            "Unsafe or overlong table or column name.");
    for (const auto ch : name)
        require(ch.category() != QChar::Other_Control && ch.category() != QChar::Other_Format,
                "Control characters in a table or column name.");
    return '"' + name.replace('"', "\"\"") + '"';
}

struct Budget {
    int rows = 0, cells = 0, positions = 0;
    void row(int fields)
    {
        cells += fields;
        require(++rows <= MaxFeatures && cells <= MaxCells, "GeoPackage row or attribute limit exceeded.");
    }
    void position(double x, double y, int epsg)
    {
        require(++positions <= MaxPositions, "GeoPackage coordinate limit exceeded.");
        require(epsg == 4326 ? (x >= -180 && x <= 180 && y >= -90 && y <= 90)
                             : (x >= 0 && x <= 700000 && y >= 0 && y <= 1300000),
                "Invalid coordinate or outside the supported CRS bounds.");
    }
};

const QStringList Types{"Geometry", "Point", "LineString", "Polygon", "MultiPoint", "MultiLineString", "MultiPolygon"};

// GeoPackageBinary and the WKB it contains have independent byte orders.
// Multi geometries contain complete WKB children, polygon rings do not.
class Decoder {
    QDataStream in;
    Budget &budget;
    int epsg;

    void order(quint8 flag)
    {
        require(flag <= 1, "Invalid WKB byte order.");
        in.setByteOrder(flag ? QDataStream::LittleEndian : QDataStream::BigEndian);
    }

    quint32 count(quint32 minimum = 1)
    {
        quint32 n;
        in >> n;
        require(in.status() == QDataStream::Ok && n >= minimum && n <= MaxPositions, "Invalid or excessive WKB count.");
        return n;
    }

    QJsonArray point()
    {
        double x, y;
        in >> x >> y;
        require(in.status() == QDataStream::Ok, "Truncated WKB position.");
        budget.position(x, y, epsg);
        return {x, y};
    }

    QJsonArray line(bool ring)
    {
        QJsonArray a;
        for (auto n = count(ring ? 4 : 2); n; --n) a.append(point());
        require(!ring || a.first() == a.last(), "Unclosed polygon ring.");
        return a;
    }

    QJsonObject geometry(int expected)
    {
        quint8 flag;
        quint32 type;
        in >> flag;
        order(flag);
        in >> type;
        require(in.status() == QDataStream::Ok && type >= 1 && type <= 6 && (!expected || type == unsigned(expected)),
                "Unsupported or inconsistent geometry. Only 2D simple and multi geometries are supported.");
        QJsonArray a;
        if (type == 1) a = point();
        else if (type == 2) a = line(false);
        else if (type == 3) {
            for (auto n = count(); n; --n) a.append(line(true));
        } else {
            for (auto n = count(); n; --n) a.append(geometry(type - 3).value("coordinates"));
        }
        return {{"type", Types.at(type)}, {"coordinates", a}};
    }

public:
    Decoder(const QByteArray &bytes, Budget &limits, int crs) : in(bytes), budget(limits), epsg(crs) {}

    QJsonObject read(int srs, int expected)
    {
        quint8 g, p, version, flags;
        in >> g >> p >> version >> flags;
        require(in.status() == QDataStream::Ok && g == 'G' && p == 'P' && version == 0 && flags <= 3,
                "Invalid, empty, extended or non-XY GeoPackage geometry.");
        order(flags & 1);
        qint32 id;
        in >> id;
        require(in.status() == QDataStream::Ok && id == srs, "Geometry CRS does not match its layer.");
        if (flags & 2) {
            double xmin, xmax, ymin, ymax;
            in >> xmin >> xmax >> ymin >> ymax;
            require(in.status() == QDataStream::Ok && std::isfinite(xmin) && std::isfinite(xmax)
                    && std::isfinite(ymin) && std::isfinite(ymax) && xmin <= xmax && ymin <= ymax,
                    "Invalid GeoPackage envelope.");
        }
        const auto result = geometry(expected);
        require(in.atEnd(), "Trailing bytes after WKB geometry.");
        return result;
    }
};

class Encoder {
    QByteArray bytes;
    QDataStream out{&bytes, QIODevice::WriteOnly};
    Budget &budget;

    void point(const QJsonArray &a)
    {
        require(a.size() == 2 && a[0].isDouble() && a[1].isDouble(), "Only numeric 2D positions can be exported.");
        const double x = a[0].toDouble(), y = a[1].toDouble();
        budget.position(x, y, 4326);
        out << x << y;
    }

    void line(const QJsonArray &a, bool ring)
    {
        require(a.size() >= (ring ? 4 : 2) && (!ring || a.first() == a.last()), "Invalid line or polygon ring.");
        out << quint32(a.size());
        for (const auto v : a) point(v.toArray());
    }

    void geometry(int type, const QJsonArray &a)
    {
        require(type >= 1 && type <= 6 && !a.isEmpty(), "Unsupported or empty GeoPackage geometry.");
        out << quint8(1) << quint32(type);
        if (type == 1) point(a);
        else if (type == 2) line(a, false);
        else {
            out << quint32(a.size());
            for (const auto v : a) {
                if (type == 3) line(v.toArray(), true);
                else geometry(type - 3, v.toArray());
            }
        }
    }

public:
    explicit Encoder(Budget &limits) : budget(limits) {}

    QByteArray write(const QJsonObject &g)
    {
        out.setByteOrder(QDataStream::LittleEndian);
        out << quint8('G') << quint8('P') << quint8(0) << quint8(1) << qint32(4326);
        geometry(Types.indexOf(g.value("type").toString()), g.value("coordinates").toArray());
        require(out.status() == QDataStream::Ok, "Could not encode GeoPackage geometry.");
        return bytes;
    }
};

class Database {
    std::unique_ptr<sqlite3, decltype(&sqlite3_close)> connection{nullptr, sqlite3_close};
    int steps = 20000;

public:
    sqlite3 *get() const { return connection.get(); }

    Database()
    {
        sqlite3 *db = nullptr;
        const int rc = sqlite3_open_v2(":memory:", &db, SQLITE_OPEN_READWRITE | SQLITE_OPEN_CREATE | SQLITE_OPEN_MEMORY, nullptr);
        connection.reset(db);
        require(rc == SQLITE_OK, "Could not initialise SQLite.");
        sqlite3_limit(db, SQLITE_LIMIT_LENGTH, MaxRowBytes);
        sqlite3_limit(db, SQLITE_LIMIT_SQL_LENGTH, 512 * 1024);
        sqlite3_limit(db, SQLITE_LIMIT_COLUMN, MaxFields + 2);
        sqlite3_limit(db, SQLITE_LIMIT_ATTACHED, 0);
        sqlite3_limit(db, SQLITE_LIMIT_EXPR_DEPTH, 32);
        sqlite3_limit(db, SQLITE_LIMIT_COMPOUND_SELECT, 4);
        sqlite3_limit(db, SQLITE_LIMIT_VDBE_OP, 100000);
        sqlite3_progress_handler(db, 1000, [](void *p) { return --*static_cast<int *>(p) <= 0 ? 1 : 0; }, &steps);
        exec("PRAGMA temp_store=MEMORY; PRAGMA max_page_count=8192;");
    }

    void exec(const char *sql)
    {
        require(sqlite3_exec(get(), sql, nullptr, nullptr, nullptr) == SQLITE_OK, "GeoPackage database operation failed.");
    }

    void readOnly(QByteArray &image)
    {
        require(image.size() >= 100 && image.size() <= Gpkg::MaxBytes && image.startsWith(QByteArrayView("SQLite format 3\0", 16))
                && image.mid(68, 4) == "GPKG", "Expected a GeoPackage database up to 32 MiB.");
        require(image[18] == 1 && image[19] == 1, "Close the writer and save a standalone GeoPackage without WAL.");
        auto *db = get();
        for (int option : {SQLITE_DBCONFIG_TRUSTED_SCHEMA, SQLITE_DBCONFIG_ENABLE_LOAD_EXTENSION,
                           SQLITE_DBCONFIG_ENABLE_TRIGGER, SQLITE_DBCONFIG_ENABLE_VIEW, SQLITE_DBCONFIG_DQS_DML})
            require(sqlite3_db_config(db, option, 0, nullptr) == SQLITE_OK, "Cannot secure this SQLite connection.");
        require(sqlite3_db_config(db, SQLITE_DBCONFIG_DEFENSIVE, 1, nullptr) == SQLITE_OK, "SQLite defensive mode unavailable.");
        require(sqlite3_deserialize(db, "main", reinterpret_cast<unsigned char *>(image.data()),
                                    image.size(), image.size(), SQLITE_DESERIALIZE_READONLY) == SQLITE_OK,
                "Could not read GeoPackage in memory.");
        exec("PRAGMA query_only=ON;");
        require(sqlite3_set_authorizer(db, [](void *, int op, const char *arg, const char *, const char *, const char *source) {
            if (source) return SQLITE_DENY;
            if (op == SQLITE_READ || op == SQLITE_SELECT) return SQLITE_OK;
            if (op == SQLITE_PRAGMA && arg && QByteArrayView(arg) == "table_xinfo") return SQLITE_OK;
            return SQLITE_DENY;
        }, nullptr) == SQLITE_OK, "Could not restrict GeoPackage queries.");
    }
};

class Statement {
    std::unique_ptr<sqlite3_stmt, decltype(&sqlite3_finalize)> handle{nullptr, sqlite3_finalize};

public:
    sqlite3_stmt *get() const { return handle.get(); }
    Statement(Database &db, const QString &sql)
    {
        sqlite3_stmt *s = nullptr;
        const int rc = sqlite3_prepare_v3(db.get(), sql.toUtf8(), -1, SQLITE_PREPARE_NO_VTAB, &s, nullptr);
        handle.reset(s);
        require(rc == SQLITE_OK && s, "Invalid or unsupported GeoPackage table or schema.");
    }

    bool next()
    {
        const int rc = sqlite3_step(get());
        require(rc == SQLITE_ROW || rc == SQLITE_DONE, "GeoPackage query failed or exceeded its limits.");
        return rc == SQLITE_ROW;
    }

    int kind(int i) const { return sqlite3_column_type(get(), i); }

    QString text(int i) const
    {
        require(kind(i) == SQLITE_TEXT, "Expected text in GeoPackage metadata.");
        const auto *p = sqlite3_column_text(get(), i);
        const int n = sqlite3_column_bytes(get(), i);
        require(p && n <= 400000 && QByteArrayView(reinterpret_cast<const char *>(p), n).isValidUtf8(),
                "Invalid or excessive GeoPackage text.");
        const auto value = QString::fromUtf8(reinterpret_cast<const char *>(p), n);
        require(value.size() <= 100000 && !value.contains(QChar::Null), "Invalid or excessive GeoPackage text.");
        return value;
    }

    qint64 integer(int i) const
    {
        require(kind(i) == SQLITE_INTEGER, "Expected a GeoPackage integer.");
        const auto value = sqlite3_column_int64(get(), i);
        require(value >= -SafeInteger && value <= SafeInteger, "Integer exceeds the exact JavaScript range.");
        return value;
    }
};

struct Layer {
    QString name, column;
    int srs = 0, epsg = 0, type = -1;
};

QList<Layer> catalogue(Database &db)
{
    QList<Layer> layers;
    QSet<QString> names;
    Statement contents(db, "SELECT table_name,data_type,srs_id FROM main.gpkg_contents NOT INDEXED");
    while (contents.next()) {
        require(layers.size() < 50, "GeoPackage exceeds 50 layers.");
        require(contents.text(1) == "features", "GeoPackage contains non-vector content. Only feature layers can be opened.");
        Layer layer;
        layer.name = contents.text(0);
        identifier(layer.name);
        const auto key = layer.name.toCaseFolded();
        require(!names.contains(key) && !key.startsWith("sqlite_") && !key.startsWith("gpkg_"),
                "Duplicate or reserved GeoPackage layer name.");
        names.insert(key);
        const auto id = contents.integer(2);
        require(id > 0 && id <= INT32_MAX, "Unsupported GeoPackage CRS.");
        layer.srs = int(id);
        layers.append(layer);
    }
    require(!layers.isEmpty(), "GeoPackage contains no vector layers.");

    Statement columns(db, "SELECT table_name,column_name,geometry_type_name,srs_id,z,m FROM main.gpkg_geometry_columns NOT INDEXED");
    while (columns.next()) {
        const auto name = columns.text(0);
        auto layer = std::find_if(layers.begin(), layers.end(), [&](const Layer &l) { return l.name == name; });
        require(layer != layers.end() && layer->type == -1, "Unexpected or duplicate GeoPackage geometry column.");
        require(columns.integer(3) == layer->srs, "Layer and geometry CRS differ.");
        require(columns.integer(4) == 0 && columns.integer(5) == 0, "GeoPackage Z and M dimensions are unsupported.");
        layer->column = columns.text(1);
        identifier(layer->column);
        const auto declared = columns.text(2).toUpper();
        for (int i = 0; i < Types.size(); ++i)
            if (Types.at(i).toUpper() == declared) layer->type = i;
        require(layer->type >= 0, "Unsupported GeoPackage geometry type.");
    }

    Statement systems(db, "SELECT srs_id,organization,organization_coordsys_id FROM main.gpkg_spatial_ref_sys NOT INDEXED");
    int count = 0;
    while (systems.next()) {
        require(++count <= 4096, "Too many spatial reference systems.");
        const auto id = systems.integer(0);
        for (auto &layer : layers) {
            if (layer.srs != id) continue;
            const auto code = systems.integer(2);
            require(!layer.epsg && systems.text(1).toUpper() == "EPSG" && (code == 4326 || code == 27700)
                    && ((id != 4326 && id != 27700) || id == code),
                    "Unsupported or ambiguous GeoPackage CRS. Use EPSG:4326 or EPSG:27700.");
            layer.epsg = int(code);
        }
    }
    for (const auto &layer : layers)
        require(layer.type >= 0 && layer.epsg, "Missing geometry or CRS metadata.");
    return layers;
}

QJsonValue attribute(const Statement &rows, int i, bool boolean)
{
    if (rows.kind(i) == SQLITE_NULL) return QJsonValue::Null;
    if (boolean) {
        const auto n = rows.integer(i);
        require(n == 0 || n == 1, "Invalid GeoPackage boolean.");
        return bool(n);
    }
    switch (rows.kind(i)) {
    case SQLITE_INTEGER: return rows.integer(i);
    case SQLITE_FLOAT: {
        const double n = sqlite3_column_double(rows.get(), i);
        require(std::isfinite(n), "Non-finite GeoPackage attribute.");
        return n;
    }
    case SQLITE_TEXT: return rows.text(i);
    default: throw QStringLiteral("Binary GeoPackage attributes are unsupported.");
    }
}

void appendLayer(Database &db, const Layer &layer, Budget &budget, QByteArray &out)
{
    const auto table = identifier(layer.name);
    // Prepare the scan with NO_VTAB before inspecting columns. Never query
    // views, evaluate generated fields or open a virtual table module.
    Statement rows(db, "SELECT * FROM main." + table + " NOT INDEXED");
    Statement schema(db, "PRAGMA main.table_xinfo(" + table + ")");
    QStringList fields;
    QSet<int> booleans;
    int pk = -1, geom = -1;
    while (schema.next()) {
        const int i = int(fields.size());
        const QString name = schema.text(1);
        identifier(name);
        require(schema.integer(6) == 0 && i < MaxFields + 2 && schema.integer(0) == i,
                "Hidden, generated or excessive GeoPackage columns.");
        fields.append(name);
        const auto type = schema.text(2).toUpper();
        if (schema.integer(5)) {
            require(pk < 0 && type == "INTEGER", "Expected one INTEGER primary key.");
            pk = i;
        } else if (name == layer.column) geom = i;
        else if (type == "BOOLEAN") booleans.insert(i);
    }
    require(pk >= 0 && geom >= 0 && sqlite3_column_count(rows.get()) == fields.size(),
            "Missing GeoPackage geometry column or INTEGER primary key.");

    QJsonObject header{{"name", layer.name}, {"type", "FeatureCollection"}};
    if (layer.epsg == 27700)
        header["crs"] = QJsonObject{{"type", "name"}, {"properties", QJsonObject{{"name", "EPSG:27700"}}}};
    out += QJsonDocument(header).toJson(QJsonDocument::Compact).chopped(1) + ",\"features\":[";
    bool first = true;
    while (rows.next()) {
        budget.row(int(fields.size()) - 2);
        require(rows.kind(geom) == SQLITE_BLOB, "Missing or invalid GeoPackage geometry.");
        const auto *p = static_cast<const char *>(sqlite3_column_blob(rows.get(), geom));
        const int size = sqlite3_column_bytes(rows.get(), geom);
        require(p && size >= 13 && size <= MaxRowBytes, "Invalid GeoPackage geometry length.");
        const auto geometry = Decoder(QByteArray::fromRawData(p, size), budget, layer.epsg).read(layer.srs, layer.type);
        QJsonObject properties;
        for (int i = 0; i < fields.size(); ++i)
            if (i != geom && i != pk) properties.insert(fields.at(i), attribute(rows, i, booleans.contains(i)));
        const QJsonObject feature{{"type", "Feature"}, {"id", rows.integer(pk)}, {"properties", properties}, {"geometry", geometry}};
        if (!first) out += ',';
        first = false;
        out += QJsonDocument(feature).toJson(QJsonDocument::Compact);
        require(out.size() <= Gpkg::MaxBytes, "Converted GeoPackage exceeds 32 MiB.");
    }
    require(!first, "Empty GeoPackage layers are unsupported.");
    out += "]}";
}

// Core GeoPackage 1.3 tables. Extents are optional and intentionally NULL.
// The layer and generated columns have no dependency on the destination path.
constexpr auto Schema = R"sql(
PRAGMA application_id=0x47504B47;
PRAGMA user_version=10300;
PRAGMA foreign_keys=ON;
BEGIN;
CREATE TABLE gpkg_spatial_ref_sys (
 srs_name TEXT NOT NULL, srs_id INTEGER NOT NULL PRIMARY KEY,
 organization TEXT NOT NULL, organization_coordsys_id INTEGER NOT NULL,
 definition TEXT NOT NULL, description TEXT);
INSERT INTO gpkg_spatial_ref_sys VALUES
 ('Undefined Cartesian SRS',-1,'NONE',-1,'undefined',NULL),
 ('Undefined geographic SRS',0,'NONE',0,'undefined',NULL),
 ('WGS 84 geodetic',4326,'EPSG',4326,
 'GEOGCS["WGS 84",DATUM["WGS_1984",SPHEROID["WGS 84",6378137,298.257223563]],PRIMEM["Greenwich",0],UNIT["degree",0.0174532925199433],AUTHORITY["EPSG","4326"]]',NULL);
CREATE TABLE gpkg_contents (
 table_name TEXT NOT NULL PRIMARY KEY, data_type TEXT NOT NULL,
 identifier TEXT UNIQUE, description TEXT DEFAULT '',
 last_change DATETIME NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
 min_x DOUBLE, min_y DOUBLE, max_x DOUBLE, max_y DOUBLE, srs_id INTEGER,
 FOREIGN KEY (srs_id) REFERENCES gpkg_spatial_ref_sys(srs_id));
INSERT INTO gpkg_contents(table_name,data_type,identifier,srs_id) VALUES('features','features','features',4326);
CREATE TABLE gpkg_geometry_columns (
 table_name TEXT NOT NULL, column_name TEXT NOT NULL, geometry_type_name TEXT NOT NULL,
 srs_id INTEGER NOT NULL, z TINYINT NOT NULL, m TINYINT NOT NULL,
 PRIMARY KEY (table_name,column_name), UNIQUE (table_name),
 FOREIGN KEY (table_name) REFERENCES gpkg_contents(table_name),
 FOREIGN KEY (srs_id) REFERENCES gpkg_spatial_ref_sys(srs_id));
)sql";

QString fieldType(const QJsonValue &v)
{
    if (v.isNull()) return {};
    if (v.isBool()) return "BOOLEAN";
    if (v.isString()) {
        const auto s = v.toString();
        require(s.size() <= 100000 && s.isValidUtf16() && !s.contains(QChar::Null), "Invalid or excessive GeoPackage text.");
        return "TEXT";
    }
    require(v.isDouble() && std::isfinite(v.toDouble()), "GeoPackage fields must contain scalar values.");
    const double n = v.toDouble();
    if (std::trunc(n) != n) return "REAL";
    require(std::abs(n) <= SafeInteger, "Integer exceeds the exact JavaScript range.");
    return "INTEGER";
}

QString unused(QString candidate, const QSet<QString> &names)
{
    while (names.contains(candidate)) candidate.prepend('_');
    return candidate;
}

void bindValue(sqlite3_stmt *s, int i, const QJsonValue &v)
{
    int rc;
    if (v.isNull() || v.isUndefined()) rc = sqlite3_bind_null(s, i);
    else if (v.isBool()) rc = sqlite3_bind_int(s, i, v.toBool());
    else if (v.isDouble()) {
        if (std::trunc(v.toDouble()) == v.toDouble()) rc = sqlite3_bind_int64(s, i, v.toInteger());
        else rc = sqlite3_bind_double(s, i, v.toDouble());
    } else {
        const auto text = v.toString().toUtf8();
        rc = sqlite3_bind_text(s, i, text.constData(), int(text.size()), SQLITE_TRANSIENT);
    }
    require(rc == SQLITE_OK, "Could not bind GeoPackage field.");
}

void populate(Database &db, const QJsonArray &features)
{
    require(!features.isEmpty() && features.size() <= MaxFeatures, "Export between 1 and 100,000 features.");
    QMap<QString, QString> fields;
    QSet<QString> names;
    QString geometryType;
    const bool ids = features.first().toObject().contains("id");
    for (const auto v : features) {
        const auto f = v.toObject();
        require(f.value("type") == "Feature" && f.value("properties").isObject(), "Invalid GeoJSON feature.");
        require(f.contains("id") == ids && (!ids || fieldType(f.value("id")) == "INTEGER"),
                "Feature IDs must be unique safe integers on every row, or absent throughout.");
        const auto type = f.value("geometry").toObject().value("type").toString();
        require(Types.indexOf(type) > 0, "Only 2D points, lines, polygons and their multi types can be exported.");
        if (geometryType.isEmpty()) geometryType = type;
        else if (geometryType != type) geometryType = "Geometry";
        const auto props = f.value("properties").toObject();
        for (auto it = props.begin(); it != props.end(); ++it) {
            const auto key = it.key();
            if (!fields.contains(key)) {
                identifier(key);
                require(fields.size() < MaxFields && !names.contains(key.toCaseFolded()),
                        "Too many fields or names that differ only by case.");
                names.insert(key.toCaseFolded());
            }
            auto &current = fields[key];
            const auto next = fieldType(it.value());
            if (current.isEmpty()) current = next;
            else if (!next.isEmpty() && next != current) {
                require((current == "REAL" && next == "INTEGER") || (current == "INTEGER" && next == "REAL"),
                        "A field contains incompatible data types.");
                current = "REAL";
            }
        }
        require(fields.size() * features.size() <= MaxCells, "GeoPackage exceeds one million attribute cells.");
    }

    db.exec(Schema);
    const auto geom = unused("geom", names);
    const auto type = geometryType.toUpper();
    Statement metadata(db, "INSERT INTO gpkg_geometry_columns VALUES('features',?,?,4326,0,0)");
    bindValue(metadata.get(), 1, geom);
    bindValue(metadata.get(), 2, type);
    metadata.next();
    QString ddl = "CREATE TABLE features (" + identifier(unused("fid", names)) + " INTEGER PRIMARY KEY AUTOINCREMENT,"
        + identifier(geom) + " " + type + " NOT NULL";
    for (auto it = fields.cbegin(); it != fields.cend(); ++it)
        ddl += "," + identifier(it.key()) + " " + (it.value().isEmpty() ? "TEXT" : it.value());
    db.exec((ddl + ")").toUtf8());
    Statement insert(db, "INSERT INTO features VALUES(?,?" + QString(",?").repeated(fields.size()) + ")");
    Budget budget;
    for (const auto v : features) {
        const auto f = v.toObject();
        auto *s = insert.get();
        sqlite3_reset(s);
        bindValue(s, 1, f.value("id"));
        const auto blob = Encoder(budget).write(f.value("geometry").toObject());
        require(sqlite3_bind_blob(s, 2, blob.constData(), int(blob.size()), SQLITE_TRANSIENT) == SQLITE_OK,
                "GeoPackage geometry is too large.");
        const auto props = f.value("properties").toObject();
        int i = 3;
        for (auto it = fields.cbegin(); it != fields.cend(); ++it) bindValue(s, i++, props.value(it.key()));
        require(sqlite3_step(s) == SQLITE_DONE, "Could not write GeoPackage. Check feature IDs and size limits.");
    }
    db.exec("COMMIT");
}
} // namespace

QByteArray Gpkg::importLayers(QByteArray image)
{
    try {
        Database db;
        db.readOnly(image);
        const auto layers = catalogue(db);
        QByteArray out = "{\"layers\":[";
        Budget budget;
        for (const auto &layer : layers) {
            if (budget.rows) out += ',';
            appendLayer(db, layer, budget, out);
        }
        out += "]}";
        require(out.size() <= MaxBytes, "Converted GeoPackage exceeds 32 MiB.");
        return out;
    } catch (const QString &error) {
        return QJsonDocument(QJsonObject{{"error", error}}).toJson(QJsonDocument::Compact);
    }
}

QString Gpkg::saveNew(const QString &staged, const QString &destination)
{
    try {
        QFile input(staged);
        require(input.open(QIODevice::ReadOnly) && input.size() <= MaxBytes, "GeoJSON export exceeds 32 MiB or cannot be read.");
        const auto json = input.read(MaxBytes + 1);
        require(json.size() == input.size() && json.size() <= MaxBytes, "Could not read staged GeoJSON.");
        const auto fc = QJsonDocument::fromJson(json).object();
        require(fc.value("type") == "FeatureCollection" && !fc.contains("crs"), "Expected a WGS84 GeoJSON collection.");
        Database db;
        populate(db, fc.value("features").toArray());
        sqlite3_int64 size = 0;
        std::unique_ptr<unsigned char, decltype(&sqlite3_free)> data(sqlite3_serialize(db.get(), "main", &size, 0), sqlite3_free);
        require(data && size > 0 && size <= MaxBytes, "GeoPackage exceeds 32 MiB or cannot be serialised.");

        // Same private staging directory as the download. A hard link creates
        // the destination atomically without following or replacing any entry.
        QFile output(staged + ".gpkg");
        require(output.open(QIODevice::WriteOnly | QIODevice::NewOnly, QFileDevice::ReadOwner | QFileDevice::WriteOwner)
                && output.write(reinterpret_cast<const char *>(data.get()), size) == size
                && output.flush() && ::fsync(output.handle()) == 0, "Could not stage GeoPackage.");
        output.close();
        for (const auto suffix : {"-wal", "-shm", "-journal"}) {
            const QFileInfo sidecar(destination + suffix);
            require(!sidecar.exists() && !sidecar.isSymLink(), "SQLite companion file exists. Choose a new name.");
        }
        require(::link(QFile::encodeName(output.fileName()), QFile::encodeName(destination)) == 0,
                "Could not create GeoPackage. Choose a new name on a filesystem supporting hard links.");
        return {};
    } catch (const QString &error) {
        return error;
    }
}
