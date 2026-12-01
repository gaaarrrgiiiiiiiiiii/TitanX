#include "titanx/risk/RiskEngine.hpp"
#include <algorithm>
#include <cmath>

namespace titanx {

RiskEngine::RiskEngine(CircuitBreaker& circuitBreaker) : circuitBreaker_(circuitBreaker) {}

RiskResult RiskEngine::checkPreTrade(const Order& order, int64_t marketReference) {
    totalChecked_.fetch_add(1, std::memory_order_relaxed);
    std::lock_guard<std::mutex> guard(mutex_);
    if (circuitBreaker_.isHalted(order.symbol)) return reject("CIRCUIT_BREAKER_HALT");
    if (order.quantity <= 0 || order.remainingQuantity != order.quantity ||
        order.accountId.empty() || order.symbol.empty() || order.symbol.size() > 20 ||
        order.price < 0 || order.price > MAX_PRICE_FIXED ||
        (!order.isMarket() && order.price == 0) ||
        (order.type == OrderType::STOP_LIMIT &&
         (order.stopPrice <= 0 || order.stopPrice > MAX_PRICE_FIXED))) {
        return reject("INVALID_ORDER");
    }
    if (!seenOrderIds_.insert(order.orderId).second) return reject("DUPLICATE_ORDER_ID");
    const auto riskPrice = order.isMarket() ? marketReference : order.price;
    if (riskPrice > 0 && order.quantity > MAX_NOTIONAL_FIXED / riskPrice)
        return reject("NOTIONAL_LIMIT_EXCEEDED");
    const auto pos = positions_[order.accountId][order.symbol];
    auto& open = exposure_[order.accountId][order.symbol];
    const auto room = order.isBuy() ? MAX_POSITION_SHARES - pos - open.buys
                                    : MAX_POSITION_SHARES + pos - open.sells;
    if (order.quantity > room) return reject("POSITION_LIMIT_EXCEEDED");
    auto last = lastTradePrices_.find(order.symbol);
    if (!order.isMarket() && last != lastTradePrices_.end() && last->second > 0) {
        const auto lastPrice = last->second;
        const auto difference = std::abs(order.price - lastPrice);
        if (difference > lastPrice / (10000 / FAT_FINGER_BPS))
            return reject("FAT_FINGER_PRICE_DEVIATION");
    }
    if ((order.isBuy() ? open.sells : open.buys) > 0)
        return reject("SELF_TRADE_PREVENTION");
    (order.isBuy() ? open.buys : open.sells) += order.quantity;
    return RiskResult::approve();
}

void RiskEngine::releaseOrder(const Order& order, int64_t quantity) {
    std::lock_guard<std::mutex> guard(mutex_);
    auto& open = exposure_[order.accountId][order.symbol];
    auto& reserved = order.isBuy() ? open.buys : open.sells;
    reserved = std::max<int64_t>(0, reserved - quantity);
}

void RiskEngine::applyTrade(const Trade& trade) {
    std::lock_guard<std::mutex> guard(mutex_);
    const auto delta = trade.aggressorSide == OrderSide::BUY ? trade.quantity : -trade.quantity;
    positions_[trade.aggressorAccountId][trade.symbol] += delta;
    positions_[trade.passiveAccountId][trade.symbol] -= delta;
    auto& passive = exposure_[trade.passiveAccountId][trade.symbol];
    auto& reserved = trade.aggressorSide == OrderSide::BUY ? passive.sells : passive.buys;
    reserved -= trade.quantity;
}

void RiskEngine::recordFill(const std::string& accountId, const std::string& symbol,
                            OrderSide side, int64_t quantity) {
    std::lock_guard<std::mutex> guard(mutex_);
    positions_[accountId][symbol] += side == OrderSide::BUY ? quantity : -quantity;
}

void RiskEngine::updateLastTradePrice(const std::string& symbol, int64_t price, SysTimePoint time) {
    {
        std::lock_guard<std::mutex> guard(mutex_);
        lastTradePrices_[symbol] = price;
    }
    circuitBreaker_.recordTrade(symbol, price, time);
}

int64_t RiskEngine::getNetPosition(const std::string& accountId, const std::string& symbol) const {
    std::lock_guard<std::mutex> guard(mutex_);
    auto account = positions_.find(accountId);
    if (account == positions_.end()) return 0;
    auto position = account->second.find(symbol);
    return position == account->second.end() ? 0 : position->second;
}

RiskEngine::PositionSnapshot RiskEngine::positions() const {
    std::lock_guard<std::mutex> guard(mutex_);
    return positions_;
}

RiskResult RiskEngine::reject(const std::string& reason) {
    totalRejected_.fetch_add(1, std::memory_order_relaxed);
    return RiskResult::rejected(reason);
}

} // namespace titanx
