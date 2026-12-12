#include "window.h"

#include "recent.h"
#include "gpkg.h"
#include <QFutureWatcher>
#include <QtConcurrent/QtConcurrentRun>
#include <QDropEvent>
#include <QMimeData>
#include "profile_save.h"
#include "scheme.h"
#include "theme.h"

#include <QApplication>
#include <QColor>
#include <QDateTime>
#include <QTimer>
#include <QTemporaryDir>
#include <QUuid>
#include <memory>
#include <QDesktopServices>
#include <QDir>
#include <QFile>
#include <QFileDialog>
#include <QFileInfo>
#include <QSettings>
#include <QStandardPaths>
#include <QJsonArray>
#include <QJsonDocument>
#include <QJsonObject>
#include <QMessageBox>
#include <QWebEngineDownloadRequest>
#include <QWebEngineFileSystemAccessRequest>
#include <QWebEngineFullScreenRequest>
#include <QWebEngineNewWindowRequest>
#include <QWebEnginePermission>
#include <QWebEngineRegisterProtocolHandlerRequest>
#include <QWebEngineProfile>
#include <QWebEngineSettings>

// Only plain web pages are handed to the browser: no other scheme (file:,
// custom handlers, the app's own omamap:) and no embedded credentials.
static bool isWebLink(const QUrl &url)
{
    return url.isValid() && (url.scheme() == QLatin1String("https") || url.scheme() == QLatin1String("http"))
        && !url.host().isEmpty() && url.userInfo().isEmpty();
}

static void openExternally(const QUrl &url)
{
    if (qEnvironmentVariableIsSet("OMAMAP_DEBUG")) qWarning().noquote() << "[open-external]" << url.toString();
    QDesktopServices::openUrl(url);
}

Page::Page(QWebEngineProfile *profile, QObject *parent)
    : QWebEnginePage(profile, parent)
{
    // target=_blank links the user clicks (attribute values) go to the default
    // browser. Script-opened windows are refused (JavascriptCanOpenWindows is off).
    connect(this, &QWebEnginePage::newWindowRequested, this, [](QWebEngineNewWindowRequest &request) {
        if (request.isUserInitiated() && isWebLink(request.requestedUrl())) openExternally(request.requestedUrl());
    });
    // The app needs no device, location, notification, clipboard-read or
    // similar permission: refuse every request, and never remember one.
    connect(this, &QWebEnginePage::permissionRequested, this, [](QWebEnginePermission permission) {
        if (qEnvironmentVariableIsSet("OMAMAP_DEBUG")) qWarning() << "[permission denied]" << permission.permissionType();
        permission.deny();
    });
    connect(this, &QWebEnginePage::fileSystemAccessRequested, this, [](QWebEngineFileSystemAccessRequest request) { request.reject(); });
    connect(this, &QWebEnginePage::registerProtocolHandlerRequested, this, [](QWebEngineRegisterProtocolHandlerRequest request) { request.reject(); });
    connect(this, &QWebEnginePage::fullScreenRequested, this, [](QWebEngineFullScreenRequest request) { request.reject(); });
}

bool Page::acceptNavigationRequest(const QUrl &url, NavigationType type, bool isMainFrame)
{
    // The window only ever shows the app itself.
    if (isMainFrame && url.scheme() == QLatin1String(SchemeHandler::Scheme) && url.host() == QLatin1String(SchemeHandler::Host)
        && (url.path() == QLatin1String("/index.html") || url.path() == QLatin1String("/")))
        return true;
    if (isMainFrame && type == NavigationTypeLinkClicked && isWebLink(url)) openExternally(url);
    // Anything else (a file dropped outside the drop handler, stray links,
    // frames) stays out.
    return false;
}

// Keep the paths from the native picker so the import bridge can distinguish
// same-stem shapefile parts in different directories.
QStringList Page::chooseFiles(FileSelectionMode mode, const QStringList &oldFiles, const QStringList &acceptedMimeTypes)
{
    const QStringList chosen = QWebEnginePage::chooseFiles(mode, oldFiles, acceptedMimeTypes);
    if (!chosen.isEmpty()) emit filesChosen(chosen);
    return {};
}

void Page::javaScriptConsoleMessage(JavaScriptConsoleMessageLevel level, const QString &message,
                                    int line, const QString &source)
{
    if (qEnvironmentVariableIsSet("OMAMAP_DEBUG") || level == ErrorMessageLevel)
        qWarning().noquote() << QStringLiteral("[page] %1:%2 %3").arg(source).arg(line).arg(message);
}

Window::Window(QWebEngineProfile *profile, SchemeHandler *scheme, ThemeWatcher *theme)
    : m_scheme(scheme)
    , m_theme(theme)
{
    auto *page = new Page(profile, this);
    page->setBackgroundColor(QColor(theme->background()));   // no white flash on open
    // Lock the engine down to what the app uses. Defaults that matter are set
    // explicitly so a Qt default change cannot loosen them.
    auto *s = page->settings();
    s->setAttribute(QWebEngineSettings::JavascriptCanAccessClipboard, true);   // Copy attributes (write)
    s->setAttribute(QWebEngineSettings::JavascriptCanPaste, false);
    s->setAttribute(QWebEngineSettings::JavascriptCanOpenWindows, false);
    s->setAttribute(QWebEngineSettings::LocalContentCanAccessRemoteUrls, false);
    s->setAttribute(QWebEngineSettings::LocalContentCanAccessFileUrls, false);
    s->setAttribute(QWebEngineSettings::AllowRunningInsecureContent, false);
    s->setAttribute(QWebEngineSettings::AllowGeolocationOnInsecureOrigins, false);
    s->setAttribute(QWebEngineSettings::AllowWindowActivationFromJavaScript, false);
    s->setAttribute(QWebEngineSettings::HyperlinkAuditingEnabled, false);
    s->setAttribute(QWebEngineSettings::DnsPrefetchEnabled, false);
    s->setAttribute(QWebEngineSettings::NavigateOnDropEnabled, false);
    s->setAttribute(QWebEngineSettings::ScreenCaptureEnabled, false);
    s->setAttribute(QWebEngineSettings::FullScreenSupportEnabled, false);
    s->setAttribute(QWebEngineSettings::WebRTCPublicInterfacesOnly, true);
    s->setAttribute(QWebEngineSettings::PluginsEnabled, false);
    s->setAttribute(QWebEngineSettings::PdfViewerEnabled, false);
    s->setAttribute(QWebEngineSettings::ErrorPageEnabled, false);
    s->setAttribute(QWebEngineSettings::FocusOnNavigationEnabled, true);
    // Links to unknown schemes (steam:, mailto:, custom handlers) never reach the desktop.
    s->setUnknownUrlSchemePolicy(QWebEngineSettings::DisallowUnknownUrlSchemes);
    setPage(page);
    setContextMenuPolicy(Qt::NoContextMenu);
    setWindowTitle(QStringLiteral("OmaMap"));
    resize(1440, 900);

    connect(page, &Page::filesChosen, this, [this](const QStringList &paths) {
        const QString error = openFiles(paths);
        if (error.isEmpty()) return;
        const QString json = QString::fromUtf8(QJsonDocument(QJsonArray{error}).toJson(QJsonDocument::Compact));
        this->page()->runJavaScript(QStringLiteral("toast('Could not open files', %1[0], 'err');").arg(json));
    });
    connect(page, &QWebEnginePage::loadFinished, this, [this](bool ok) {
        if (!ok) return;
        m_ready = true;
        if (m_recovered) {
            m_recovered = false;
            this->page()->runJavaScript(QStringLiteral("setTimeout(function () { toast('OmaMap recovered', 'The map stopped unexpectedly (often from running out of memory) and was restarted. Reopen your files or profile.', 'warn'); }, 300);"));
        }
        this->page()->runJavaScript(QStringLiteral("window.OmaMap && window.OmaMap.setHost({ version: \"" OMAMAP_VERSION "\" });"));
        pushTheme();
        flush();
        if (qEnvironmentVariableIsSet("OMAMAP_SELFTEST")) {
            fprintf(stderr, "OMAMAP_SELFTEST_READY\n");
            fflush(stderr);
            const QString script = qEnvironmentVariable("OMAMAP_SELFTEST_JS");
            if (!script.isEmpty()) this->page()->runJavaScript(script);
            selfTestWhenReady(++m_selfTestGeneration, QDateTime::currentMSecsSinceEpoch() + 45000);
        }
    });
    connect(profile, &QWebEngineProfile::downloadRequested, this, &Window::saveDownload);

    // If the page's process dies (most often out of memory on a huge file),
    // reload instead of leaving a blank window. Give up after three crashes in
    // a minute so a crash loop cannot spin forever.
    connect(page, &QWebEnginePage::renderProcessTerminated, this, [this](QWebEnginePage::RenderProcessTerminationStatus status, int) {
        if (status == QWebEnginePage::NormalTerminationStatus) return;
        const qint64 now = QDateTime::currentMSecsSinceEpoch();
        m_crashes.append(now);
        while (!m_crashes.isEmpty() && now - m_crashes.first() > 60000) m_crashes.removeFirst();
        if (m_crashes.size() > 3) {
            qCritical("omamap: the page keeps crashing; not reloading.");
            return;
        }
        m_ready = false;
        m_recovered = true;
        m_scheme->revokeAll();   // URLs handed to the dead page must not outlive it
        QTimer::singleShot(500, this, [this] { load(QUrl(QStringLiteral("%1://%2/index.html").arg(SchemeHandler::Scheme, SchemeHandler::Host))); });
    });
    connect(theme, &ThemeWatcher::changed, this, [this, page] {
        page->setBackgroundColor(QColor(m_theme->background()));
        pushTheme();
    });
    load(QUrl(QStringLiteral("%1://%2/index.html").arg(SchemeHandler::Scheme, SchemeHandler::Host)));
}

void Window::pushTheme()
{
    if (!m_ready) return;
    const QString json = QString::fromUtf8(QJsonDocument(m_theme->current()).toJson(QJsonDocument::Compact));
    page()->runJavaScript(QStringLiteral("window.OmaMap && window.OmaMap.applyTheme(%1);").arg(json));
}

// The page saves profiles and table exports as blob downloads; ask where to
// put them. Nothing else may download.
void Window::saveDownload(QWebEngineDownloadRequest *download)
{
    if (qEnvironmentVariableIsSet("OMAMAP_DEBUG"))
        qWarning().noquote() << "[download]" << download->url().toString() << "page match" << (download->page() == page()) << download->suggestedFileName();
    if (download->page() != page() || download->isSavePageDownload() || download->url().scheme() != QLatin1String("blob")
        || !download->url().path().startsWith(QStringLiteral("omamap://app/"))) {
        download->cancel();
        return;
    }

    const QString suggested = QFileInfo(download->suggestedFileName()).fileName();
    const QString lowerExt = QFileInfo(suggested).suffix().toLower();
    const QString gpkgFilter = QStringLiteral("GeoPackage, new file only (*.gpkg)");
    QString requiredExt;
    QString dialogTitle;
    QString dialogFilter;
    QString settingsKey;
    QString stageName;
    bool isProfile = false;
    if (lowerExt == QLatin1String("omamap")) {
        requiredExt = QStringLiteral(".omamap");
        dialogTitle = QStringLiteral("Save OmaMap profile");
        dialogFilter = QStringLiteral("OmaMap profile (*.omamap)");
        settingsKey = QStringLiteral("profiles/lastDir");
        stageName = QStringLiteral("profile.omamap");
        isProfile = true;
    } else if (lowerExt == QLatin1String("csv")) {
        requiredExt = QStringLiteral(".csv");
        dialogTitle = QStringLiteral("Export CSV");
        dialogFilter = QStringLiteral("CSV files (*.csv)");
        settingsKey = QStringLiteral("exports/lastDir");
        stageName = QStringLiteral("export.csv");
    } else if (lowerExt == QLatin1String("geojson")) {
        requiredExt = QStringLiteral(".geojson");
        dialogTitle = QStringLiteral("Export GeoJSON or GeoPackage");
        dialogFilter = QStringLiteral("GeoJSON files (*.geojson);;") + gpkgFilter;
        settingsKey = QStringLiteral("exports/lastDir");
        stageName = QStringLiteral("export.geojson");
    } else {
        download->cancel();
        return;
    }

    QSettings settings;
    QString dir = settings.value(settingsKey).toString();
    if (dir.isEmpty() || !QFileInfo(dir).isDir()) dir = QStandardPaths::writableLocation(QStandardPaths::DocumentsLocation);
    if (dir.isEmpty() || !QFileInfo(dir).isDir()) dir = QDir::homePath();

    QString target = qEnvironmentVariable("OMAMAP_SAVE_PATH");   // tests: no dialog
    const bool dialog = target.isEmpty();
    QString selected;
    if (dialog) {
        target = QFileDialog::getSaveFileName(this, dialogTitle, QDir(dir).filePath(suggested), dialogFilter, &selected);
    }
    if (target.isEmpty()) { download->cancel(); return; }
    const bool isGpkg = lowerExt == "geojson" && (selected == gpkgFilter || target.endsWith(".gpkg", Qt::CaseInsensitive));
    if (isGpkg) {
        if (target.endsWith(".geojson", Qt::CaseInsensitive)) target.chop(8);
        requiredExt = ".gpkg";
    }
    if (!target.endsWith(requiredExt, Qt::CaseInsensitive)) {
        target += requiredExt;
        // The dialog confirmed replacing the name as typed, not this one.
        if (dialog && !isGpkg && QFileInfo::exists(target)
            && QMessageBox::question(this, isProfile ? QStringLiteral("Replace profile?") : QStringLiteral("Replace file?"),
                   QStringLiteral("%1 already exists. Replace it?").arg(QFileInfo(target).fileName()),
                   QMessageBox::Yes | QMessageBox::Cancel, QMessageBox::Cancel) != QMessageBox::Yes) {
            download->cancel();
            return;
        }
    }
    const QFileInfo info(target);
    if (isGpkg && (info.exists() || info.isSymLink())) {
        download->cancel();
        page()->runJavaScript(QStringLiteral("toast('Could not export', 'GeoPackage already exists. Choose a new name.', 'err');"));
        return;
    }
    settings.setValue(settingsKey, info.absolutePath());
    // Stage in a private directory on the destination filesystem. Keep any
    // existing destination file until the complete replacement is durable.
    const auto staging = std::make_shared<QTemporaryDir>(info.absolutePath() + QStringLiteral("/.omamap-save-XXXXXX"));
    const QString failToast = isProfile
        ? QStringLiteral("toast('Could not save the profile', 'The file could not be written. Your previous profile is unchanged.', 'err');")
        : QStringLiteral("toast('Could not export', 'The destination file could not be written.', 'err');");
    if (!staging->isValid()) {
        download->cancel();
        page()->runJavaScript(failToast);
        return;
    }
    download->setDownloadDirectory(staging->path());
    download->setDownloadFileName(stageName);
    const QString path = info.absoluteFilePath();
    connect(download, &QWebEngineDownloadRequest::isFinishedChanged, this, [this, download, path, staging, stageName, isProfile, isGpkg, failToast] {
        if (!download->isFinished()) return;
        if (isGpkg && download->state() == QWebEngineDownloadRequest::DownloadCompleted) {
            auto *watcher = new QFutureWatcher<QString>(this);
            connect(watcher, &QFutureWatcher<QString>::finished, this, [this, watcher, path] {
                const auto error = watcher->result();
                watcher->deleteLater();
                const auto arg = QString::fromUtf8(QJsonDocument(QJsonArray{error.isEmpty() ? path : error}).toJson(QJsonDocument::Compact));
                page()->runJavaScript((error.isEmpty() ? QStringLiteral("window.OmaMap && window.OmaMap.exportSaved(%1[0]);")
                                                       : QStringLiteral("toast('Could not export', %1[0], 'err');")).arg(arg));
            });
            watcher->setFuture(QtConcurrent::run([staging, stageName, path] {
                const auto error = Gpkg::saveNew(staging->filePath(stageName), path);
                staging->remove();
                return error;
            }));
            return;
        }
        if (download->state() == QWebEngineDownloadRequest::DownloadCompleted
            && commitProfile(staging->filePath(stageName), path)) {
            if (isProfile) Recent::add(path);
            const QString arg = QString::fromUtf8(QJsonDocument(QJsonArray{path}).toJson(QJsonDocument::Compact));
            const QString cb = isProfile ? QStringLiteral("profileSaved") : QStringLiteral("exportSaved");
            page()->runJavaScript(QStringLiteral("window.OmaMap && window.OmaMap.%1(%2[0]);").arg(cb, arg));
        } else {
            page()->runJavaScript(failToast);
        }
        staging->remove();
    });
    download->accept();
}

// WebEngine would otherwise pass a raw SQLite File to the JavaScript parser.
// Keep mixed local drops together on the same path as a picker selection.
void Window::dropEvent(QDropEvent *event)
{
    QStringList paths;
    bool hasPackage = false;
    for (const auto &url : event->mimeData()->urls()) {
        if (!url.isLocalFile()) return QWebEngineView::dropEvent(event);
        paths << url.toLocalFile();
        hasPackage |= paths.last().endsWith(".gpkg", Qt::CaseInsensitive);
    }
    if (!hasPackage) return QWebEngineView::dropEvent(event);
    event->setDropAction(Qt::CopyAction);
    event->accept();
    page()->runJavaScript(QStringLiteral("document.body.classList.remove('dragging');"));
    const auto error = openFiles(paths);
    if (!error.isEmpty()) {
        const auto arg = QString::fromUtf8(QJsonDocument(QJsonArray{error}).toJson(QJsonDocument::Compact));
        page()->runJavaScript(QStringLiteral("toast('Could not open files', %1[0], 'err');").arg(arg));
    }
}

QString Window::openFiles(const QStringList &paths)
{
    auto batch = expandShapefileCompanions(paths);
    if (!batch.error.isEmpty()) return batch.error;
    queueFiles(std::move(batch.files));
    return {};
}

void Window::queueFiles(QList<ImportFile> files)
{
    if (files.isEmpty()) return;
    m_pending.append(std::move(files));
    flush();
}

void Window::flush()
{
    if (!m_ready) return;
    while (!m_pending.isEmpty()) {
        const auto batch = m_pending.takeFirst();
        const QString batchId = QUuid::createUuid().toString(QUuid::Id128);
        QJsonArray list;
        QStringList opened;
        for (const auto &file : batch) {
            opened << file.path;
            QJsonObject item{
                {"url", m_scheme->shareFile(file, batchId)},
                {"name", QFileInfo(file.path).fileName()},
                {"size", static_cast<double>(file.size)},
            };
            if (file.shapeGroup >= 0) item.insert("shapeGroup", file.shapeGroup);
            list.append(item);
        }
        Recent::addMany(opened);
        const QJsonArray args{list, m_scheme->releaseUrl(batchId)};
        const QString json = QString::fromUtf8(QJsonDocument(args).toJson(QJsonDocument::Compact));
        page()->runJavaScript(QStringLiteral("window.OmaMap && window.OmaMap.openUrls(...%1);").arg(json));
    }
}

// Test completion follows the requested page condition, not a guessed load
// time. The timer only polls that condition; its deadline is a failure bound.
// A recovered renderer starts a new generation so old callbacks cannot quit it.
void Window::selfTestWhenReady(int generation, qint64 deadline)
{
    if (!m_ready || generation != m_selfTestGeneration) return;
    QString condition = qEnvironmentVariable("OMAMAP_SELFTEST_WAIT");
    if (condition.isEmpty()) condition = QStringLiteral("Parser.jobs.size === 0 && document.getElementById('loading').hidden");
    page()->runJavaScript(QStringLiteral("Boolean(%1)").arg(condition), [this, generation, deadline](const QVariant &result) {
        if (!m_ready || generation != m_selfTestGeneration) return;
        if (result.toBool()) { selfTest(); return; }
        if (QDateTime::currentMSecsSinceEpoch() >= deadline) {
            qCritical("omamap: self-test condition was not reached before the deadline");
            QApplication::exit(1);
            return;
        }
        QTimer::singleShot(25, this, [this, generation, deadline] { selfTestWhenReady(generation, deadline); });
    });
}

// OMAMAP_SELFTEST=1: report page state as JSON on stdout, optionally save a
// screenshot to OMAMAP_SELFTEST_SHOT, then quit. Used by tests/host-smoke.sh.
void Window::selfTest()
{
    const QString js = QStringLiteral(
        "JSON.stringify({worker: !!Parser.worker && !Parser.failed, mode: STATE.mode, basemap: STATE.basemapId,"
        " bg: getComputedStyle(document.body).backgroundColor, font: getComputedStyle(document.body).fontFamily,"
        " datasets: STATE.datasets.map(function (d) { return d.name + ':' + d.featureCount; }),"
        " errors: Array.from(document.querySelectorAll('.toast.err')).map(function (t) { return t.textContent; }),"
        " notices: Array.from(document.querySelectorAll('.toast')).map(function (t) { return t.firstChild.textContent; })})");
    page()->runJavaScript(js, [this](const QVariant &result) {
        printf("%s\n", result.toString().toUtf8().constData());
        fflush(stdout);
        const QString shot = qEnvironmentVariable("OMAMAP_SELFTEST_SHOT");
        if (!shot.isEmpty()) grab().save(shot);
        QApplication::quit();
    });
}
