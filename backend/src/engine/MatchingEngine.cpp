#include "titanx/engine/MatchingEngine.hpp"
#include <algorithm>
#include <spdlog/spdlog.h>

namespace titanx {

MatchingEngine::MatchingEngine(RiskEngine& riskEngine) : riskEngine_(riskEngine) {}

std::vector<Trade> MatchingEngine::submit(const Order& order) {
    return submitDetailed(order).trades;
}

Submission MatchingEngine::submitDetailed(const Order& order) {
    std::unique_lock lock(mutex_);
    if (isHalted()) {
        emit(OrderEvent::rejected(order, "ENGINE_HALTED"));
        return {OrderStatus::REJECTED, "ENGINE_HALTED", {}};
    }
    auto existing = instruments_.find(order.symbol);
    const auto marketPrice = order.isMarket() && existing != instruments_.end()
        ? existing->second.book.marketRiskPrice(order) : 0;
    const auto result = riskEngine_.checkPreTrade(order, marketPrice);
    if (!result.approved) {
        emit(OrderEvent::rejected(order, result.reason));
        return {OrderStatus::REJECTED, result.reason, {}};
    }
    try {
        append({{"kind", "submit"}, {"order", order.to_json()}});
    } catch (...) {
        riskEngine_.releaseOrder(order, order.quantity);
        throw;
    }
    auto& instrument = instruments_.try_emplace(order.symbol, order.symbol).first->second;
    emit(OrderEvent::received(order));
    if (order.type == OrderType::STOP_LIMIT) {
        instrument.stops.push_back(order);
        emit(OrderEvent::resting(order));
        if (auto activated = checkStops(instrument, order.symbol, order.orderId)) return std::move(*activated);
        return {OrderStatus::PENDING, "STOP_ACCEPTED", {}};
    }
    auto submission = execute(instrument, order);
    if (!submission.trades.empty()) checkStops(instrument, order.symbol);
    return submission;
}

Submission MatchingEngine::execute(Instrument& instrument, const Order& order) {
    const auto start = SteadyClock::now();
    auto trades = instrument.book.match(order);
    const auto micros = std::chrono::duration_cast<std::chrono::microseconds>(
        SteadyClock::now() - start).count();
    int64_t filled = 0;
    fills_ += trades.size();
    for (const auto& trade : trades) {
        filled += trade.quantity;
        riskEngine_.applyTrade(trade);
        riskEngine_.updateLastTradePrice(trade.symbol, trade.price, order.createdAt);
        try { fillConsumer_({trade, static_cast<long>(micros)}); }
        catch (const std::exception& error) {
            if (recovering_) throw;
            spdlog::error("Fill projection: {}", error.what());
        }
        const auto snapshot = order.withRemainingQuantity(order.quantity - filled);
        emit(filled == order.quantity ? OrderEvent::filled(snapshot, trade)
                                      : OrderEvent::partiallyFilled(snapshot, trade));
    }

    const auto* resting = instrument.book.findOrder(order.orderId);
    riskEngine_.releaseOrder(order, order.quantity - (resting ? resting->remainingQuantity : 0));
    if (resting) {
        emit(OrderEvent::resting(*resting));
        return {resting->status, "", std::move(trades)};
    }
    if (filled == order.quantity) return {OrderStatus::FILLED, "", std::move(trades)};
    const auto remainder = order.withRemainingQuantity(order.quantity - filled);
    emit(OrderEvent::cancelled(remainder.withStatus(OrderStatus::CANCELLED)));
    return {filled ? OrderStatus::PARTIALLY_FILLED : OrderStatus::CANCELLED,
            "REMAINDER_CANCELLED", std::move(trades)};
}

bool MatchingEngine::cancel(const std::string& symbol, const std::string& orderId,
                            const std::string& accountId) {
    std::unique_lock lock(mutex_);
    auto instrument = instruments_.find(symbol);
    if (instrument == instruments_.end()) return false;
    auto& book = instrument->second.book;
    auto& stops = instrument->second.stops;
    auto stop = std::find_if(stops.begin(), stops.end(),
                             [&](const Order& order) { return order.orderId == orderId; });
    const auto* current = stop == stops.end() ? book.findOrder(orderId) : &*stop;
    if (!current || (!accountId.empty() && current->accountId != accountId)) return false;
    const auto order = *current;
    append({{"kind", "cancel"}, {"symbol", symbol}, {"orderId", orderId}});
    if (stop == stops.end()) book.removeFromBook(orderId);
    else stops.erase(stop);
    riskEngine_.releaseOrder(order, order.remainingQuantity);
    emit(OrderEvent::cancelled(order.withStatus(OrderStatus::CANCELLED)));
    return true;
}

std::optional<OrderBookSnapshot> MatchingEngine::getSnapshot(const std::string& symbol, int depth) {
    std::shared_lock lock(mutex_);
    auto instrument = instruments_.find(symbol);
    if (instrument == instruments_.end()) return std::nullopt;
    return instrument->second.book.snapshot(depth);
}

std::optional<Submission> MatchingEngine::checkStops(Instrument& instrument, const std::string& symbol,
                                                     const std::string& trackedOrder) {
    std::optional<Submission> tracked;
    while (!riskEngine_.isHalted(symbol)) {
        const auto price = instrument.book.lastTradePriceValue();
        if (!price) break;
        auto triggered = std::find_if(instrument.stops.begin(), instrument.stops.end(),
            [&](const Order& stop) { return stop.isBuy() ? *price >= stop.stopPrice : *price <= stop.stopPrice; });
        if (triggered == instrument.stops.end()) break;
        auto order = *triggered;
        instrument.stops.erase(triggered);
        order.type = OrderType::LIMIT;
        auto outcome = execute(instrument, order);
        if (order.orderId == trackedOrder) tracked = std::move(outcome);
    }
    return tracked;
}

void MatchingEngine::halt() {
    std::unique_lock lock(mutex_);
    halted_.store(true);
    append({{"kind", "halt"}});
}

void MatchingEngine::resume() {
    std::unique_lock lock(mutex_);
    append({{"kind", "resume"}});
    halted_.store(false);
}

void MatchingEngine::setEventConsumer(std::function<void(const OrderEvent&)> consumer) {
    eventConsumer_ = std::move(consumer);
}

void MatchingEngine::setFillConsumer(std::function<void(const FillEvent&)> consumer) {
    fillConsumer_ = std::move(consumer);
}

void MatchingEngine::setCommandJournal(std::function<void(const nlohmann::json&)> journal) {
    journal_ = std::move(journal);
}

void MatchingEngine::append(const nlohmann::json& command) {
    if (recovering_) return;
    if (journalFailed_) throw std::runtime_error("Command journal requires restart");
    try { journal_(command); }
    catch (...) {
        journalFailed_ = true;
        halted_.store(true);
        throw;
    }
}

void MatchingEngine::replay(const nlohmann::json& command) {
    recovering_ = true;
    try {
        const auto kind = command.at("kind").get<std::string>();
        if (kind == "submit") {
            const auto& data = command.at("order");
            auto order = Order::create(data.at("accountId"), data.at("symbol"),
                order_side_from_string(data.at("side")), order_type_from_string(data.at("type")),
                price_to_fixed(data.at("price").get<std::string>()),
                price_to_fixed(data.at("stopPrice").get<std::string>()), data.at("quantity"));
            order.orderId = data.at("orderId");
            order.createdAt = SysTimePoint(std::chrono::milliseconds(data.at("createdAt").get<int64_t>()));
            if (submitDetailed(order).status == OrderStatus::REJECTED)
                throw std::runtime_error("Persisted order rejected during replay");
        } else if (kind == "cancel") {
            if (!cancel(command.at("symbol"), command.at("orderId")))
                throw std::runtime_error("Persisted cancellation rejected during replay");
        } else if (kind == "halt") halt();
        else if (kind == "resume") resume();
        else throw std::runtime_error("Unknown journal command");
    } catch (...) {
        recovering_ = false;
        throw;
    }
    recovering_ = false;
}

void MatchingEngine::emit(const OrderEvent& event) {
    if (recovering_) return;
    try { eventConsumer_(event); }
    catch (const std::exception& error) { spdlog::error("Order event projection: {}", error.what()); }
}

} // namespace titanx
