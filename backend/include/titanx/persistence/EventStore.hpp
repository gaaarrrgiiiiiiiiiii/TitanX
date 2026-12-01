#pragma once
#include "titanx/event/OrderEvent.hpp"
#include <atomic>
#include <string>
#include <vector>

typedef struct pg_conn PGconn;

namespace titanx {
class EventStore {
public:
    explicit EventStore(const std::string& connection);
    ~EventStore();
    EventStore(const EventStore&) = delete;
    EventStore& operator=(const EventStore&) = delete;

    std::vector<nlohmann::json> readCommands();
    void appendCommand(const nlohmann::json& command);
    void append(const OrderEvent& event);
    void projectTrade(const Trade& trade);
    bool ready() const { return ready_.load(); }

private:
    PGconn* connection_ = nullptr;
    std::atomic<bool> ready_{false};
};
} // namespace titanx
