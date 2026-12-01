#pragma once

#include "titanx/engine/OrderBook.hpp"
#include "titanx/event/OrderEvent.hpp"
#include "titanx/event/FillEvent.hpp"
#include "titanx/risk/RiskEngine.hpp"
#include <atomic>
#include <functional>
#include <shared_mutex>
#include <unordered_map>
#include <vector>

namespace titanx {

struct Submission {
    OrderStatus status;
    std::string reason;
    std::vector<Trade> trades;
};

class MatchingEngine {
public:
    explicit MatchingEngine(RiskEngine& riskEngine);

    std::vector<Trade> submit(const Order& order);
    Submission submitDetailed(const Order& order);
    bool cancel(const std::string& symbol, const std::string& orderId,
                const std::string& accountId = "");
    std::optional<OrderBookSnapshot> getSnapshot(const std::string& symbol, int depth);

    void halt();
    void resume();
    bool isHalted() const { return halted_.load(); }
    uint64_t totalFills() const { return fills_.load(); }

    void setEventConsumer(std::function<void(const OrderEvent&)> consumer);
    void setFillConsumer(std::function<void(const FillEvent&)> consumer);
    void setCommandJournal(std::function<void(const nlohmann::json&)> journal);
    void replay(const nlohmann::json& command);

private:
    struct Instrument {
        explicit Instrument(const std::string& symbol) : book(symbol) {}
        OrderBook book;
        std::vector<Order> stops;
    };

    // One sequencer keeps reservation, matching, and command order consistent.
    mutable std::shared_mutex mutex_;
    std::unordered_map<std::string, Instrument> instruments_;
    RiskEngine& riskEngine_;
    std::atomic<bool> halted_{false};
    std::atomic<uint64_t> fills_{0};
    bool recovering_ = false;
    bool journalFailed_ = false;

    std::function<void(const OrderEvent&)> eventConsumer_ = [](const OrderEvent&) {};
    std::function<void(const FillEvent&)> fillConsumer_ = [](const FillEvent&) {};
    std::function<void(const nlohmann::json&)> journal_ = [](const nlohmann::json&) {};

    Submission execute(Instrument& instrument, const Order& order);
    std::optional<Submission> checkStops(Instrument& instrument, const std::string& symbol,
                                         const std::string& trackedOrder = "");
    void emit(const OrderEvent& event);
    void append(const nlohmann::json& command);
};

} // namespace titanx
