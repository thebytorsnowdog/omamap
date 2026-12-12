#pragma once

#include <QByteArray>
#include <QString>

namespace Gpkg {
inline constexpr qint64 MaxBytes = 32 * 1024 * 1024;

// The scheme serves a JSON object containing either layers or an error.
// The input buffer owns SQLite's read-only database image for the whole call.
QByteArray importLayers(QByteArray image);

// Convert a staged GeoJSON download. Empty result means the new file was
// published. The destination must not exist, even at commit time.
QString saveNew(const QString &staged, const QString &destination);
}
