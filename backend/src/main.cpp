#include "titanx/gateway/HttpServer.hpp"
#include "titanx/persistence/EventStore.hpp"
#include "titanx/persistence/RedisPositionCache.hpp"
#include <cstdlib>
#include <spdlog/spdlog.h>

static std::string env(const char* name, const char* fallback = "") {
    const auto* value = std::getenv(name);
    return value ? value : fallback;
}

int main() {
    try {
        const auto db = env("TITANX_DB_URL");
        if (db.empty()) throw std::invalid_argument("TITANX_DB_URL is required");
        const auto port = std::stoi(env("TITANX_HTTP_PORT", "8081"));
        if (port < 1 || port > 65535) throw std::invalid_argument("Invalid HTTP port");

        titanx::CircuitBreaker breaker;
        titanx::RiskEngine risk(breaker);
        titanx::MatchingEngine engine(risk);
        titanx::EventStore eventStore(db);
        engine.setFillConsumer([&](const titanx::FillEvent& fill) { eventStore.projectTrade(fill.trade); });
        for (const auto& command : eventStore.readCommands()) engine.replay(command);
        engine.setCommandJournal([&](const auto& command) { eventStore.appendCommand(command); });
        engine.setEventConsumer([&](const auto& event) { eventStore.append(event); });

        const auto redisHost = env("TITANX_REDIS_HOST");
        std::unique_ptr<titanx::RedisPositionCache> cache;
        if (!redisHost.empty()) {
            cache = std::make_unique<titanx::RedisPositionCache>(
                redisHost, std::stoi(env("TITANX_REDIS_PORT", "6379")));
            for (const auto& [account, positions] : risk.positions())
                for (const auto& [symbol, qty] : positions) cache->setPosition(account, symbol, qty);
            engine.setFillConsumer([&](const titanx::FillEvent& fill) {
                const auto& trade = fill.trade;
                eventStore.projectTrade(trade);
                for (const auto& account : {trade.aggressorAccountId, trade.passiveAccountId})
                    cache->setPosition(account, trade.symbol, risk.getNetPosition(account, trade.symbol));
                cache->publishFill(trade.symbol, trade.to_json().dump());
            });
        }
        titanx::JwtTokenService jwt;
        titanx::TokenBucketRateLimiter limiter;
        titanx::HttpServer server(engine, breaker, jwt, limiter, risk,
            [&] { return eventStore.ready(); }, static_cast<uint16_t>(port), env("TITANX_HTTP_BIND", "127.0.0.1"));
        if (!jwt.enabled()) spdlog::info("Authentication is disabled. The API is read-only.");
        server.start();
    } catch (const std::exception& error) {
        spdlog::error("TitanX failed: {}", error.what());
        return 1;
    }
}
