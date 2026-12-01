#include "titanx/model/Trade.hpp"
#include <sstream>

namespace titanx {
namespace {
unsigned long long stableHash(const std::string& first, const std::string& second) {
    unsigned long long hash = 14695981039346656037ULL;
    for (const auto& value : {first, second}) {
        for (unsigned char byte : value) {
            hash ^= byte;
            hash *= 1099511628211ULL;
        }
    }
    return hash;
}

std::string stableTradeId(const Order& aggressor, const Order& passive) {
    const auto a = stableHash(aggressor.orderId, passive.orderId);
    const auto b = stableHash(passive.orderId, aggressor.orderId);
    char value[37];
    std::snprintf(value, sizeof(value), "%08x-%04x-%04x-%04x-%012llx",
        static_cast<unsigned>(a >> 32), static_cast<unsigned>((a >> 16) & 0xffff),
        static_cast<unsigned>(0x8000 | (a & 0xfff)),
        static_cast<unsigned>(0x8000 | ((b >> 48) & 0x3fff)), b & 0xffffffffffffULL);
    return value;
}
} // namespace

Trade Trade::create(const Order& aggressor,
                    const Order& passive,
                    int64_t fillPrice,
                    int64_t fillQty) {
    return Trade{
        stableTradeId(aggressor, passive),
        aggressor.symbol,
        aggressor.orderId,
        aggressor.accountId,
        passive.orderId,
        passive.accountId,
        fillPrice,
        fillQty,
        aggressor.side,
        aggressor.createdAt
    };
}

nlohmann::json Trade::to_json() const {
    nlohmann::json j;
    j["tradeId"]            = tradeId;
    j["symbol"]             = symbol;
    j["aggressorOrderId"]   = aggressorOrderId;
    j["aggressorAccountId"] = aggressorAccountId;
    j["passiveOrderId"]     = passiveOrderId;
    j["passiveAccountId"]   = passiveAccountId;
    j["price"]              = price_to_string(price);
    j["quantity"]           = quantity;
    j["aggressorSide"]      = titanx::to_string(aggressorSide);
    auto ms = std::chrono::duration_cast<std::chrono::milliseconds>(
        executedAt.time_since_epoch()).count();
    j["executedAt"] = ms;
    return j;
}

std::string Trade::to_string() const {
    std::ostringstream oss;
    oss << "Trade{" << symbol
        << " " << titanx::to_string(aggressorSide)
        << " qty=" << quantity
        << " @ " << price_to_string(price)
        << ", aggressor=" << aggressorOrderId.substr(0, 8)
        << ", passive=" << passiveOrderId.substr(0, 8)
        << "}";
    return oss.str();
}

} // namespace titanx
