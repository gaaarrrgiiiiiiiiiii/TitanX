#include "titanx/gateway/HttpServer.hpp"
#include <openssl/crypto.h>
#include <algorithm>
#include <charconv>
#include <cstdlib>
#include <sstream>

namespace titanx {
namespace {
using nlohmann::json;

crow::response respond(int status, const json& data) {
    crow::response reply(status, data.dump());
    reply.set_header("Content-Type", "application/json");
    reply.set_header("Cache-Control", "no-store");
    reply.set_header("X-Content-Type-Options", "nosniff");
    return reply;
}

bool permitted(const JwtClaims& claims, const std::string& scope) {
    return std::find(claims.permissions.begin(), claims.permissions.end(), scope) != claims.permissions.end();
}

std::string normalizeSymbol(std::string value) {
    if (value.empty() || value.size() > 20) throw std::invalid_argument("Invalid symbol");
    for (char& c : value) {
        if (c >= 'a' && c <= 'z') c -= 'a' - 'A';
        if (!((c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '.' || c == '-'))
            throw std::invalid_argument("Invalid symbol");
    }
    return value;
}

int64_t getPrice(const json& body, const char* key) {
    if (!body.contains(key) || body[key].is_null()) return 0;
    if (body[key].is_string()) return price_to_fixed(body[key].get<std::string>());
    if (body[key].is_number()) return price_to_fixed(body[key].get<double>());
    throw std::invalid_argument("Invalid price");
}

bool matchesKey(const char* keyName, const std::string& supplied) {
    const auto* key = std::getenv(keyName);
    if (!key) return false;
    auto size = std::char_traits<char>::length(key);
    return size >= 32 && size == supplied.size() && CRYPTO_memcmp(key, supplied.data(), size) == 0;
}
} // namespace

HttpServer::HttpServer(MatchingEngine& engine, CircuitBreaker& circuitBreaker,
                       JwtTokenService& jwtService, TokenBucketRateLimiter& rateLimiter,
                       RiskEngine& risk, std::function<bool()> ready,
                       uint16_t port, std::string bindAddress)
    : engine_(engine), circuitBreaker_(circuitBreaker), jwtService_(jwtService),
      rateLimiter_(rateLimiter), port_(port), bindAddress_(std::move(bindAddress)),
      risk_(risk), ready_(std::move(ready)) {
    setupRoutes();
}

JwtClaims HttpServer::authenticate(const crow::request& req) {
    const auto& header = req.get_header_value("Authorization");
    if (header.compare(0, 7, "Bearer ") != 0) return {};
    return jwtService_.validateAndExtract(header.substr(7));
}

void HttpServer::setupRoutes() {
    CROW_ROUTE(app_, "/api/v1/auth/login").methods(crow::HTTPMethod::POST)
    ([this](const crow::request& req) {
        if (!jwtService_.enabled()) return respond(503, {{"error", "AUTH_DISABLED"}});
        if (!rateLimiter_.tryAcquire("global", "login")) return respond(429, {{"error", "RATE_LIMIT"}});
        if (req.body.size() > 4096) return respond(413, {{"error", "REQUEST_TOO_LARGE"}});
        try {
            const auto body = json::parse(req.body);
            const auto account = body.at("accountId").get<std::string>();
            const auto key = body.at("password").get<std::string>();
            std::vector<std::string> scopes;
            if (account == "operator" && matchesKey("TITANX_OPERATOR_KEY", key)) scopes = {"READ", "ADMIN"};
            if (account == "trader" && matchesKey("TITANX_TRADER_KEY", key)) scopes = {"READ", "TRADE"};
            if (account == "trader2" && matchesKey("TITANX_SECOND_TRADER_KEY", key)) scopes = {"READ", "TRADE"};
            if (scopes.empty()) return respond(401, {{"error", "UNAUTHORIZED"}});
            return respond(200, {{"accessToken", jwtService_.generateAccessToken(account, scopes)},
                                 {"expiresIn", 900}});
        } catch (const std::exception&) {
            return respond(400, {{"error", "INVALID_REQUEST"}});
        }
    });

    CROW_ROUTE(app_, "/api/v1/orders").methods(crow::HTTPMethod::POST)
    ([this](const crow::request& req) {
        const auto claims = authenticate(req);
        if (!claims.valid) return respond(401, {{"error", "UNAUTHORIZED"}});
        if (!permitted(claims, "TRADE")) return respond(403, {{"error", "FORBIDDEN"}});
        if (!ready_()) return respond(503, {{"error", "JOURNAL_UNAVAILABLE"}});
        if (!rateLimiter_.tryAcquire(claims.accountId, "submit")) return respond(429, {{"error", "RATE_LIMIT"}});
        if (req.body.size() > 4096) return respond(413, {{"error", "REQUEST_TOO_LARGE"}});
        try {
            const auto body = json::parse(req.body);
            const auto& quantity = body.at("quantity");
            if (!quantity.is_number_integer() || quantity < 1 || quantity > 20000)
                return respond(400, {{"error", "INVALID_QUANTITY"}});
            const auto order = Order::create(claims.accountId, normalizeSymbol(body.at("symbol")),
                order_side_from_string(body.at("side")), order_type_from_string(body.at("type")),
                getPrice(body, "price"), getPrice(body, "stopPrice"), quantity.get<int64_t>());
            const auto started = SteadyClock::now();
            const auto submission = engine_.submitDetailed(order);
            const auto elapsed = SteadyClock::now() - started;
            const auto seconds = std::chrono::duration<double>(elapsed).count();
            for (size_t i = 0; i < latencyBounds_.size(); ++i)
                if (seconds <= latencyBounds_[i]) ++latencyBuckets_[i];
            latencyNanos_ += std::chrono::duration_cast<std::chrono::nanoseconds>(elapsed).count();
            ++latencyCount_;
            auto trades = json::array();
            for (const auto& t : submission.trades)
                trades.push_back({{"tradeId", t.tradeId}, {"price", price_to_string(t.price)}, {"quantity", t.quantity}});
            return respond(submission.status == OrderStatus::REJECTED ? 422 : 200, {
                {"orderId", order.orderId}, {"status", to_string(submission.status)},
                {"reason", submission.reason}, {"trades", trades}});
        } catch (const std::invalid_argument&) {
            return respond(400, {{"error", "INVALID_REQUEST"}});
        } catch (const json::exception&) {
            return respond(400, {{"error", "INVALID_REQUEST"}});
        } catch (const std::exception&) {
            return respond(503, {{"error", "ORDER_UNAVAILABLE"}});
        }
    });

    CROW_ROUTE(app_, "/api/v1/orders/<string>").methods(crow::HTTPMethod::DELETE)
    ([this](const crow::request& req, const std::string& orderId) {
        const auto claims = authenticate(req);
        if (!claims.valid) return respond(401, {{"error", "UNAUTHORIZED"}});
        if (!permitted(claims, "TRADE")) return respond(403, {{"error", "FORBIDDEN"}});
        if (!rateLimiter_.tryAcquire(claims.accountId, "cancel")) return respond(429, {{"error", "RATE_LIMIT"}});
        const auto* symbol = req.url_params.get("symbol");
        if (!symbol || orderId.size() != 36) return respond(400, {{"error", "INVALID_REQUEST"}});
        try {
            if (!engine_.cancel(normalizeSymbol(symbol), orderId, claims.accountId))
                return respond(404, {{"error", "ORDER_NOT_FOUND"}});
            return respond(200, {{"orderId", orderId}, {"status", "CANCELLED"}});
        } catch (const std::invalid_argument&) {
            return respond(400, {{"error", "INVALID_REQUEST"}});
        } catch (const std::exception&) {
            return respond(503, {{"error", "ORDER_UNAVAILABLE"}});
        }
    });

    CROW_ROUTE(app_, "/api/v1/orderbook/<string>")
    ([this](const crow::request& req, const std::string& symbol) {
        if (!rateLimiter_.tryAcquire("global", "book")) return respond(429, {{"error", "RATE_LIMIT"}});
        int depth = 10;
        if (const auto* input = req.url_params.get("depth")) {
            std::string_view value(input);
            auto [end, error] = std::from_chars(value.data(), value.data() + value.size(), depth);
            if (error != std::errc{} || end != value.data() + value.size() || depth < 1 || depth > 100)
                return respond(400, {{"error", "INVALID_DEPTH"}});
        }
        try {
            auto book = engine_.getSnapshot(normalizeSymbol(symbol), depth);
            return book ? respond(200, book->to_json()) : respond(404, {{"error", "SYMBOL_NOT_FOUND"}});
        } catch (const std::invalid_argument&) {
            return respond(400, {{"error", "INVALID_SYMBOL"}});
        }
    });

    CROW_ROUTE(app_, "/api/v1/health")([this] {
        const auto ready = ready_();
        return respond(ready ? 200 : 503, {{"ready", ready}, {"halted", engine_.isHalted()},
                                             {"circuitBreakers", circuitBreaker_.haltStatus()}});
    });

    CROW_ROUTE(app_, "/metrics")([this] {
        std::ostringstream metrics;
        metrics << "# TYPE titanx_orders_checked_total counter\ntitanx_orders_checked_total " << risk_.totalChecked()
                << "\n# TYPE titanx_orders_rejected_total counter\ntitanx_orders_rejected_total " << risk_.totalRejected()
                << "\n# TYPE titanx_order_fills_total counter\ntitanx_order_fills_total " << engine_.totalFills()
                << "\n# TYPE titanx_requests_rate_limited_total counter\ntitanx_requests_rate_limited_total " << rateLimiter_.totalLimited()
                << "\n# TYPE titanx_journal_ready gauge\ntitanx_journal_ready " << ready_()
                << "\n# TYPE titanx_engine_halted gauge\ntitanx_engine_halted " << engine_.isHalted() << "\n";
        metrics << "# TYPE titanx_submission_latency_seconds histogram\n";
        const auto count = latencyCount_.load();
        uint64_t preceding = 0;
        for (size_t i = 0; i < latencyBounds_.size(); ++i) {
            preceding = std::clamp(latencyBuckets_[i].load(), preceding, count);
            metrics << "titanx_submission_latency_seconds_bucket{le=\"" << latencyBounds_[i]
                    << "\"} " << preceding << '\n';
        }
        metrics << "titanx_submission_latency_seconds_bucket{le=\"+Inf\"} " << count
                << "\ntitanx_submission_latency_seconds_count " << count
                << "\ntitanx_submission_latency_seconds_sum " << latencyNanos_.load() / 1e9 << '\n';
        crow::response reply(metrics.str());
        reply.set_header("Content-Type", "text/plain; version=0.0.4; charset=utf-8");
        return reply;
    });

    auto admin = [this](const crow::request& req, bool halt) {
        const auto claims = authenticate(req);
        if (!claims.valid) return respond(401, {{"error", "UNAUTHORIZED"}});
        if (!permitted(claims, "ADMIN")) return respond(403, {{"error", "FORBIDDEN"}});
        if (!rateLimiter_.tryAcquire(claims.accountId, "admin")) return respond(429, {{"error", "RATE_LIMIT"}});
        try {
            if (halt) engine_.halt();
            else engine_.resume();
            return respond(200, {{"halted", engine_.isHalted()}});
        } catch (const std::exception&) {
            return respond(503, {{"error", "JOURNAL_UNAVAILABLE"}});
        }
    };
    CROW_ROUTE(app_, "/api/v1/admin/halt").methods(crow::HTTPMethod::POST)
    ([admin](const crow::request& req) { return admin(req, true); });
    CROW_ROUTE(app_, "/api/v1/admin/resume").methods(crow::HTTPMethod::POST)
    ([admin](const crow::request& req) { return admin(req, false); });
}

void HttpServer::start() {
    app_.bindaddr(bindAddress_).port(port_).multithreaded().run();
}
void HttpServer::stop() { app_.stop(); }

} // namespace titanx
