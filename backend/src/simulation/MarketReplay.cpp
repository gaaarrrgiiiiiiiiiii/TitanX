#include "titanx/engine/MatchingEngine.hpp"
#include <iostream>
#include <spdlog/spdlog.h>

using namespace titanx;
using nlohmann::json;

static json scenario(bool volatility) {
    CircuitBreaker breaker;
    RiskEngine risk(breaker);
    MatchingEngine engine(risk);
    auto frames = json::array();
    const std::string symbol = "AAPL";
    auto send = [&](std::string account, OrderSide side, OrderType type,
                    const char* price, int64_t quantity, const char* description) {
        auto order = Order::create(account, symbol, side, type, price_to_fixed(std::string(price)),
                                   0, quantity);
        order.createdAt = SysTimePoint(std::chrono::seconds(1700000000 + frames.size()));
        auto result = engine.submitDetailed(order);
        auto trades = json::array();
        for (const auto& trade : result.trades) {
            trades.push_back({{"price", price_to_string(trade.price)},
                              {"quantity", trade.quantity}, {"side", to_string(trade.aggressorSide)}});
        }
        frames.push_back({
            {"description", description}, {"side", to_string(side)}, {"type", to_string(type)},
            {"quantity", quantity}, {"price", price}, {"status", to_string(result.status)},
            {"reason", result.reason}, {"trades", trades},
            {"book", engine.getSnapshot(symbol, 6)->to_json()}, {"halted", breaker.isHalted(symbol)}
        });
    };
    using S = OrderSide;
    using T = OrderType;
    send("bid-1", S::BUY, T::LIMIT, "149.94", 230, "A market maker opens the bid side.");
    send("ask-1", S::SELL, T::LIMIT, "150.00", 160, "The first ask sets a six-cent spread.");
    send("bid-2", S::BUY, T::LIMIT, "149.90", 410, "Another bid adds depth below the best bid.");
    send("ask-2", S::SELL, T::LIMIT, "150.04", 180, "A second ask queues at a higher price.");
    send("buyer", S::BUY, T::MARKET, "0", 80, "A market buy trades against the best ask.");
    send("bid-3", S::BUY, T::LIMIT, "149.97", 320, "A new best bid narrows the spread.");
    send("ask-3", S::SELL, T::LIMIT, volatility ? "159.00" : "150.08", 260,
         "A seller adds a higher level.");
    send("buyer", S::BUY, T::MARKET, "0", 130, "The buy order sweeps two ask levels.");
    send("bid-4", S::BUY, T::LIMIT, "149.85", 510, "Another buyer joins below the best price.");
    if (volatility) {
        send("buyer", S::BUY, T::MARKET, "0", 169, "A sweep reaches $159 and triggers the price halt.");
        send("buyer", S::BUY, T::MARKET, "0", 30, "The circuit breaker rejects the next order.");
    } else {
        send("seller", S::SELL, T::MARKET, "0", 75, "A market sell hits the best bid.");
        send("ask-4", S::SELL, T::LIMIT, "150.02", 210, "Fresh liquidity returns to the ask side.");
        send("buyer", S::BUY, T::FOK, "150.02", 300, "Fill-or-kill cancels when the full quantity is unavailable.");
        send("buyer", S::BUY, T::MARKET, "0", 40, "A small order trades at the new best ask.");
    }
    return {{"label", volatility ? "Volatility halt" : "Regular trading"}, {"frames", frames}};
}

int main() {
    spdlog::set_level(spdlog::level::off);
    std::cout << json{{"symbol", "AAPL"}, {"scenarios", json::array({scenario(false), scenario(true)})}}.dump() << '\n';
}
