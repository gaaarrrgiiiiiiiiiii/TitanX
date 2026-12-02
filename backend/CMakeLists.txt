cmake_minimum_required(VERSION 3.20)
project(TitanX VERSION 1.0.0 LANGUAGES CXX)

set(CMAKE_CXX_STANDARD 17)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
set(CMAKE_CXX_EXTENSIONS OFF)
set(CMAKE_EXPORT_COMPILE_COMMANDS ON)
option(TITANX_BUILD_SERVER "Build the Crow and PostgreSQL server" ON)
option(TITANX_BUILD_SCHEDULER "Build the C++ dashboard API and Redis workers" ON)
include(CTest)
include(FetchContent)
if(POLICY CMP0135)
  cmake_policy(SET CMP0135 NEW)
endif()

find_package(Threads REQUIRED)
find_package(nlohmann_json 3.12 CONFIG QUIET)
if(NOT TARGET nlohmann_json::nlohmann_json)
  FetchContent_Declare(nlohmann_json
    URL https://codeload.github.com/nlohmann/json/tar.gz/refs/tags/v3.12.0
    URL_HASH SHA256=4b92eb0c06d10683f7447ce9406cb97cd4b453be18d7279320f7b2f025c10187)
  FetchContent_MakeAvailable(nlohmann_json)
endif()
find_package(spdlog 1.15 CONFIG QUIET)
if(NOT TARGET spdlog::spdlog)
  FetchContent_Declare(spdlog
    URL https://codeload.github.com/gabime/spdlog/tar.gz/refs/tags/v1.15.3
    URL_HASH SHA256=15a04e69c222eb6c01094b5c7ff8a249b36bb22788d72519646fb85feb267e67)
  FetchContent_MakeAvailable(spdlog)
endif()

add_library(titanx_core STATIC
  src/model/Order.cpp src/model/Trade.cpp src/engine/OrderBook.cpp
  src/engine/MatchingEngine.cpp src/risk/RiskEngine.cpp src/risk/CircuitBreaker.cpp
  src/event/OrderEvent.cpp)
target_include_directories(titanx_core PUBLIC include)
target_link_libraries(titanx_core PUBLIC nlohmann_json::nlohmann_json spdlog::spdlog Threads::Threads)

add_executable(titanx_replay src/simulation/MarketReplay.cpp)
target_link_libraries(titanx_replay PRIVATE titanx_core)
add_executable(titanx_simulation src/simulation/OrderGenerator.cpp)
target_link_libraries(titanx_simulation PRIVATE titanx_core)

if(TITANX_BUILD_SERVER OR TITANX_BUILD_SCHEDULER)
  find_package(hiredis CONFIG QUIET)
  if(NOT TARGET hiredis::hiredis)
    find_package(PkgConfig REQUIRED)
    pkg_check_modules(HIREDIS REQUIRED IMPORTED_TARGET hiredis)
    add_library(hiredis::hiredis ALIAS PkgConfig::HIREDIS)
  endif()
  find_package(Crow CONFIG QUIET)
  if(NOT TARGET Crow::Crow)
    FetchContent_Declare(crow
      URL https://codeload.github.com/CrowCpp/Crow/tar.gz/refs/tags/v1.3.0
      URL_HASH SHA256=a485c2d27d98b85655f4b8b5628aeab847bae10a41b89b07a8fb7aae52c0298f
      SOURCE_SUBDIR titanx-headers-only)
    FetchContent_MakeAvailable(crow)
    find_path(TITANX_ASIO_INCLUDE_DIR asio.hpp REQUIRED)
    add_library(titanx_crow INTERFACE)
    add_library(Crow::Crow ALIAS titanx_crow)
    target_include_directories(titanx_crow SYSTEM INTERFACE "${crow_SOURCE_DIR}/include" "${TITANX_ASIO_INCLUDE_DIR}")
    target_compile_definitions(titanx_crow INTERFACE ASIO_STANDALONE ASIO_NO_DEPRECATED)
    if(WIN32)
      target_link_libraries(titanx_crow INTERFACE ws2_32 mswsock)
    endif()
  endif()
endif()
if(TITANX_BUILD_SCHEDULER)
  add_executable(titanx_scheduler src/scheduler/main.cpp)
  target_link_libraries(titanx_scheduler PRIVATE Crow::Crow hiredis::hiredis nlohmann_json::nlohmann_json Threads::Threads)
endif()

if(TITANX_BUILD_SERVER)
  find_package(PostgreSQL REQUIRED)
  find_package(OpenSSL REQUIRED)
  find_package(jwt-cpp CONFIG QUIET)
  if(NOT TARGET jwt-cpp::jwt-cpp)
    set(JWT_BUILD_EXAMPLES OFF CACHE BOOL "" FORCE)
    set(JWT_BUILD_TESTS OFF CACHE BOOL "" FORCE)
    FetchContent_Declare(jwt_cpp
      URL https://codeload.github.com/Thalhammer/jwt-cpp/tar.gz/refs/tags/v0.7.1
      URL_HASH SHA256=e52f247d5e62fac5da6191170998271a70ce27f747f2ce8fde9b09f96a5375a4)
    FetchContent_MakeAvailable(jwt_cpp)
  endif()
  add_executable(titanx_server src/main.cpp src/gateway/HttpServer.cpp
    src/gateway/JwtTokenService.cpp src/gateway/TokenBucketRateLimiter.cpp
    src/persistence/EventStore.cpp src/persistence/RedisPositionCache.cpp)
  target_link_libraries(titanx_server PRIVATE titanx_core Crow::Crow PostgreSQL::PostgreSQL
    hiredis::hiredis jwt-cpp::jwt-cpp OpenSSL::Crypto)
endif()

if(BUILD_TESTING)
  find_package(GTest 1.17 CONFIG QUIET)
  if(NOT TARGET GTest::gtest_main)
    FetchContent_Declare(googletest
      URL https://codeload.github.com/google/googletest/tar.gz/refs/tags/v1.17.0
      URL_HASH SHA256=65fab701d9829d38cb77c14acdc431d2108bfdbf8979e40eb8ae567edf10b27c)
    FetchContent_MakeAvailable(googletest)
  endif()
  add_executable(titanx_tests tests/OrderBookTest.cpp tests/RiskEngineTest.cpp tests/MatchingEngineTest.cpp)
  target_link_libraries(titanx_tests PRIVATE titanx_core GTest::gtest_main)
  include(GoogleTest)
  gtest_discover_tests(titanx_tests PROPERTIES TIMEOUT 15)
endif()
