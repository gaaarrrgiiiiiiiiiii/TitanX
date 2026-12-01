#pragma once

#include "titanx/model/OrderType.hpp"
#include "titanx/model/OrderSide.hpp"
#include "titanx/model/OrderStatus.hpp"

#include <nlohmann/json.hpp>
#include <string>
#include <chrono>
#include <optional>
#include <cmath>
#include <cstdint>
#include <stdexcept>

namespace titanx {

/**
 * ============================================================
 * TitanX Order — Core Domain Object (C++17)
 * ============================================================
 *
 * Key design decisions:
 *
 * 1. FIXED-POINT PRICES (int64_t, scale factor 10^8):
 *    $150.00 is stored as 15000000000.
 *    Integer arithmetic is 50-100x faster than BigDecimal.
 *    This is what every HFT firm uses — Citadel, Jane Street, LMAX.
 *
 * 2. VALUE SEMANTICS with copy-on-modify:
 *    withRemainingQuantity() returns a new Order copy.
 *    No shared mutable state → no data races.
 *
 * 3. FIFO ordering via createdAt for price-time priority.
 */

// Price scale: 1 unit = 10^-8 dollars (8 decimal places)
static constexpr int64_t PRICE_SCALE = 100'000'000LL;
static constexpr int64_t MAX_PRICE_FIXED = 5'000'000LL * PRICE_SCALE;

// Convert a double price to fixed-point (for input parsing)
inline int64_t price_to_fixed(double price) {
    if (!std::isfinite(price) || price < 0 ||
        price > static_cast<double>(MAX_PRICE_FIXED) / PRICE_SCALE)
        throw std::invalid_argument("Price outside supported range");
    return std::llround(price * PRICE_SCALE);
}

// Convert a string price to fixed-point
inline int64_t price_to_fixed(const std::string& price_str) {
    const auto decimal = price_str.find('.');
    const auto whole = price_str.substr(0, decimal);
    const auto fraction = decimal == std::string::npos ? std::string{} : price_str.substr(decimal + 1);
    if (whole.empty() || whole.size() > 7 || fraction.size() > 8 ||
        (decimal != std::string::npos && fraction.empty()) ||
        whole.find_first_not_of("0123456789") != std::string::npos ||
        fraction.find_first_not_of("0123456789") != std::string::npos)
        throw std::invalid_argument("Price must be a decimal with at most eight fractional digits");
    auto fixed = std::stoll(whole) * PRICE_SCALE;
    if (!fraction.empty()) fixed += std::stoll(fraction + std::string(8 - fraction.size(), '0'));
    if (fixed > MAX_PRICE_FIXED) throw std::invalid_argument("Price outside supported range");
    return fixed;
}

// Convert fixed-point back to double (for output formatting)
inline double fixed_to_price(int64_t fixed) {
    return static_cast<double>(fixed) / PRICE_SCALE;
}

// Format fixed-point as string with 2 decimal places
inline std::string price_to_string(int64_t fixed) {
    char fraction[10];
    std::snprintf(fraction, sizeof(fraction), "%08lld",
                  static_cast<long long>(std::abs(fixed % PRICE_SCALE)));
    std::string decimals(fraction);
    while (decimals.size() > 2 && decimals.back() == '0') decimals.pop_back();
    const auto whole = fixed / PRICE_SCALE;
    return (fixed < 0 && whole == 0 ? "-" : "") + std::to_string(whole) + "." + decimals;
}

using SteadyClock = std::chrono::steady_clock;
using TimePoint   = std::chrono::steady_clock::time_point;
using SystemClock = std::chrono::system_clock;
using SysTimePoint = std::chrono::system_clock::time_point;

struct Order {
    std::string   orderId;
    std::string   accountId;
    std::string   symbol;
    OrderSide     side;
    OrderType     type;
    int64_t       price;              // fixed-point, 0 for MARKET orders
    int64_t       stopPrice;          // fixed-point, 0 if not STOP_LIMIT
    int64_t       quantity;
    int64_t       remainingQuantity;
    OrderStatus   status;
    SysTimePoint  createdAt;
    SysTimePoint  updatedAt;

    // ---- Factory method ----
    static Order create(const std::string& accountId,
                        const std::string& symbol,
                        OrderSide side,
                        OrderType type,
                        int64_t price,
                        int64_t stopPrice,
                        int64_t quantity);

    // ---- Copy-on-modify (functional update) ----
    [[nodiscard]] Order withRemainingQuantity(int64_t newRemaining) const;
    [[nodiscard]] Order withStatus(OrderStatus newStatus) const;

    // ---- Convenience ----
    bool isBuy()    const { return side == OrderSide::BUY; }
    bool isSell()   const { return side == OrderSide::SELL; }
    bool isMarket() const { return type == OrderType::MARKET; }
    bool isActive() const {
        return status == OrderStatus::PENDING ||
               status == OrderStatus::PARTIALLY_FILLED;
    }

    // FIFO ordering: earlier orders have priority within a price level
    bool operator<(const Order& other) const {
        // For std::priority_queue (max-heap), we invert:
        // we want earliest first, so "less" = later timestamp
        return createdAt > other.createdAt;
    }

    // JSON serialization
    nlohmann::json to_json() const;
    std::string to_string() const;
};

// Generate a UUID-like string
std::string generate_uuid();

} // namespace titanx
