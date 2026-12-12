cmake_minimum_required(VERSION 3.21)
project(omamap VERSION 0.4.0 LANGUAGES CXX)

set(CMAKE_CXX_STANDARD 17)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
set(CMAKE_AUTOMOC ON)
include(GNUInstallDirs)

# A binary run from its own build directory loads this checkout's core, so
# `cmake --build build && build/omamap` picks up edits without installing.
# Packages turn this off: an installed binary then never reads web code from
# the (possibly temporary, possibly shared) directory it was built in.
option(OMAMAP_DEV_CORE "Let a binary in its build directory load the checkout's core" ON)

find_package(Qt6 6.8 REQUIRED COMPONENTS Core Concurrent Gui Widgets Network WebEngineCore WebEngineWidgets)
find_package(SQLite3 3.38 REQUIRED)

add_library(gpkg STATIC gpkg.cpp gpkg.h)
if(NOT TARGET SQLite3::SQLite3)
  add_library(SQLite3::SQLite3 ALIAS SQLite::SQLite3)
endif()
target_link_libraries(gpkg PUBLIC Qt6::Core SQLite3::SQLite3)
target_include_directories(gpkg PUBLIC ${CMAKE_CURRENT_SOURCE_DIR})

add_executable(omamap
  main.cpp
  ipc.cpp ipc.h
  profile_save.cpp profile_save.h
  recent.cpp recent.h
  scheme.cpp scheme.h
  regular_file.cpp regular_file.h
  shapefile_companions.cpp shapefile_companions.h
  theme.cpp theme.h
  trusted_core.cpp trusted_core.h
  window.cpp window.h
)

target_compile_definitions(omamap PRIVATE
  OMAMAP_VERSION="${PROJECT_VERSION}"
  OMAMAP_INSTALLED_CORE="${CMAKE_INSTALL_FULL_DATADIR}/omamap/core"
)
if(OMAMAP_DEV_CORE)
  target_compile_definitions(omamap PRIVATE
    OMAMAP_SOURCE_CORE="${CMAKE_CURRENT_SOURCE_DIR}/../core"
    OMAMAP_BUILD_DIR="${CMAKE_CURRENT_BINARY_DIR}")
endif()
target_link_libraries(omamap PRIVATE
  gpkg Qt6::Concurrent Qt6::Core Qt6::Gui Qt6::Widgets Qt6::Network Qt6::WebEngineCore Qt6::WebEngineWidgets)

include(CTest)
if(BUILD_TESTING)
  add_executable(gpkg-test ../tests/gpkg.cpp)
  target_link_libraries(gpkg-test PRIVATE gpkg)
  add_test(NAME gpkg-roundtrip COMMAND gpkg-test)
  add_executable(profile-save-test ../tests/profile-save.cpp profile_save.cpp)
  target_include_directories(profile-save-test PRIVATE ${CMAKE_CURRENT_SOURCE_DIR})
  target_link_libraries(profile-save-test PRIVATE Qt6::Core)
  add_test(NAME profile-save COMMAND profile-save-test)
  add_executable(recent-test ../tests/recent.cpp recent.cpp)
  target_include_directories(recent-test PRIVATE ${CMAKE_CURRENT_SOURCE_DIR})
  target_link_libraries(recent-test PRIVATE Qt6::Core)
  add_test(NAME recent COMMAND recent-test)
  add_executable(trusted-core-test ../tests/trusted-core.cpp trusted_core.cpp)
  target_include_directories(trusted-core-test PRIVATE ${CMAKE_CURRENT_SOURCE_DIR})
  target_link_libraries(trusted-core-test PRIVATE Qt6::Core)
  add_test(NAME trusted-core COMMAND trusted-core-test)
  add_executable(ipc-test ../tests/ipc.cpp ipc.cpp)
  target_include_directories(ipc-test PRIVATE ${CMAKE_CURRENT_SOURCE_DIR})
  target_link_libraries(ipc-test PRIVATE Qt6::Core)
  add_test(NAME ipc COMMAND ipc-test)
  add_executable(regular-file-test ../tests/regular-file.cpp regular_file.cpp)
  target_include_directories(regular-file-test PRIVATE ${CMAKE_CURRENT_SOURCE_DIR})
  add_test(NAME regular-file COMMAND regular-file-test)
  add_executable(shapefile-companions-test ../tests/shapefile-companions.cpp shapefile_companions.cpp regular_file.cpp)
  target_include_directories(shapefile-companions-test PRIVATE ${CMAKE_CURRENT_SOURCE_DIR})
  target_link_libraries(shapefile-companions-test PRIVATE Qt6::Core)
  add_test(NAME shapefile-companions COMMAND shapefile-companions-test)
endif()

install(TARGETS omamap RUNTIME DESTINATION ${CMAKE_INSTALL_BINDIR})
install(DIRECTORY ../core/ DESTINATION ${CMAKE_INSTALL_DATADIR}/omamap/core)
install(FILES ../packaging/omamap.desktop DESTINATION ${CMAKE_INSTALL_DATADIR}/applications)
install(FILES ../packaging/omamap-mime.xml DESTINATION ${CMAKE_INSTALL_DATADIR}/mime/packages RENAME omamap.xml)
install(FILES ../packaging/omamap.svg DESTINATION ${CMAKE_INSTALL_DATADIR}/icons/hicolor/scalable/apps)
install(FILES ../LICENSE DESTINATION ${CMAKE_INSTALL_DATADIR}/licenses/omamap)
