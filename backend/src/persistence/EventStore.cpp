#include "titanx/persistence/EventStore.hpp"
#include <libpq-fe.h>
#include <memory>
#include <stdexcept>

namespace titanx {
namespace {
using Reply = std::unique_ptr<PGresult, decltype(&PQclear)>;
}

EventStore::EventStore(const std::string& connection) {
    std::unique_ptr<PGconn, decltype(&PQfinish)> db(PQconnectdb(connection.c_str()), PQfinish);
    if (!db || PQstatus(db.get()) != CONNECTION_OK)
        throw std::runtime_error("PostgreSQL connection unavailable");
    Reply deadline(PQexec(db.get(), "SET statement_timeout = '5s'"), PQclear);
    if (!deadline || PQresultStatus(deadline.get()) != PGRES_COMMAND_OK)
        throw std::runtime_error("Unable to set the journal query timeout");
    Reply lock(PQexec(db.get(), "SELECT pg_try_advisory_lock(361710451)"), PQclear);
    if (!lock || PQresultStatus(lock.get()) != PGRES_TUPLES_OK ||
        PQntuples(lock.get()) != 1 || std::string(PQgetvalue(lock.get(), 0, 0)) != "t")
        throw std::runtime_error("TitanX command journal already has a writer");
    Reply schema(PQexec(db.get(), "CREATE TABLE IF NOT EXISTS engine_commands ("
        " sequence BIGSERIAL PRIMARY KEY, payload JSONB NOT NULL,"
        " committed_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP )"), PQclear);
    if (!schema || PQresultStatus(schema.get()) != PGRES_COMMAND_OK)
        throw std::runtime_error("Unable to initialize the command journal");
    connection_ = db.release();
    ready_.store(true);
}

EventStore::~EventStore() {
    if (connection_) PQfinish(connection_);
}

std::vector<nlohmann::json> EventStore::readCommands() {
    Reply rows(PQexec(connection_, "SELECT payload FROM engine_commands ORDER BY sequence"), PQclear);
    if (!rows || PQresultStatus(rows.get()) != PGRES_TUPLES_OK)
        throw std::runtime_error("Unable to read the command journal");
    std::vector<nlohmann::json> commands;
    for (int row = 0; row < PQntuples(rows.get()); ++row)
        commands.push_back(nlohmann::json::parse(PQgetvalue(rows.get(), row, 0)));
    return commands;
}

void EventStore::appendCommand(const nlohmann::json& command) {
    if (!ready()) throw std::runtime_error("Command journal unavailable");
    const auto payload = command.dump();
    const char* args[] = {payload.c_str()};
    Reply result(PQexecParams(connection_, "INSERT INTO engine_commands(payload) VALUES ($1::jsonb)",
                             1, nullptr, args, nullptr, nullptr, 0), PQclear);
    if (!result || PQresultStatus(result.get()) != PGRES_COMMAND_OK) {
        ready_.store(false);
        throw std::runtime_error("Command journal write failed");
    }
}

void EventStore::append(const OrderEvent& event) {
    const auto eventType = to_string(event.type);
    const auto payload = event.to_json().dump();
    const char* args[] = {event.eventId.c_str(), eventType.c_str(), event.orderId.c_str(),
                         event.accountId.c_str(), event.symbol.c_str(), payload.c_str()};
    Reply result(PQexecParams(connection_, "INSERT INTO order_events "
        "(event_id, event_type, order_id, account_id, symbol, payload) "
        "VALUES ($1, $2, $3, $4, $5, $6::jsonb)", 6, nullptr, args, nullptr, nullptr, 0), PQclear);
    if (!result || PQresultStatus(result.get()) != PGRES_COMMAND_OK)
        throw std::runtime_error("Order event projection unavailable");
}

void EventStore::projectTrade(const Trade& trade) {
    const auto price = price_to_string(trade.price);
    const auto quantity = std::to_string(trade.quantity);
    const auto side = to_string(trade.aggressorSide);
    const auto timestamp = std::to_string(std::chrono::duration_cast<std::chrono::milliseconds>(
        trade.executedAt.time_since_epoch()).count());
    const char* args[] = {trade.tradeId.c_str(), trade.symbol.c_str(), trade.aggressorOrderId.c_str(),
        trade.aggressorAccountId.c_str(), trade.passiveOrderId.c_str(), trade.passiveAccountId.c_str(),
        price.c_str(), quantity.c_str(), side.c_str(), timestamp.c_str()};
    Reply result(PQexecParams(connection_, "INSERT INTO trades "
        "(trade_id, symbol, aggressor_order_id, aggressor_acct, passive_order_id, passive_acct,"
        " fill_price, fill_quantity, aggressor_side, executed_at) "
        "VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,to_timestamp($10::double precision / 1000)) "
        "ON CONFLICT (trade_id) DO NOTHING",
        10, nullptr, args, nullptr, nullptr, 0), PQclear);
    if (!result || PQresultStatus(result.get()) != PGRES_COMMAND_OK)
        throw std::runtime_error("Trade projection unavailable");
}
} // namespace titanx
