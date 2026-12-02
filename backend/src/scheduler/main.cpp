#include <crow.h>
#include <hiredis/hiredis.h>
#include <nlohmann/json.hpp>

#include <chrono>
#include <csignal>
#include <cstdlib>
#include <fstream>
#include <iostream>
#include <map>
#include <memory>
#include <random>
#include <stdexcept>
#include <string>
#include <thread>
#include <vector>

using Json = nlohmann::json;
using namespace std::chrono_literals;

namespace {
volatile std::sig_atomic_t stopping = 0;

std::string setting(const char* name, const char* fallback = "") {
    const auto* value = std::getenv(name);
    return value && *value ? value : fallback;
}

std::string readFile(const std::string& path) {
    std::ifstream file(path, std::ios::binary);
    if (!file) throw std::runtime_error("Cannot open " + path);
    return {std::istreambuf_iterator<char>(file), {}};
}

class Broker {
public:
    explicit Broker(const std::string& url) {
        if (url.rfind("redis://", 0) != 0)
            throw std::runtime_error("Expected a private redis:// host and port");
        auto endpoint = url.substr(8);
        const auto slash = endpoint.find('/');
        const auto database = slash == std::string::npos ? "" : endpoint.substr(slash + 1);
        endpoint = endpoint.substr(0, slash);
        const auto separator = endpoint.rfind(':');
        auto host = separator == std::string::npos ? endpoint : endpoint.substr(0, separator);
        const auto port = separator == std::string::npos ? 6379 : std::stoi(endpoint.substr(separator + 1));
        if (host.size() > 2 && host.front() == '[' && host.back() == ']')
            host = host.substr(1, host.size() - 2);
        if (host.empty() || host.find('@') != std::string::npos || port < 1 || port > 65535)
            throw std::runtime_error("Invalid Redis endpoint");

        const timeval timeout{2, 0};
        connection_.reset(redisConnectWithTimeout(host.c_str(), port, timeout));
        if (!connection_ || connection_->err || redisSetTimeout(connection_.get(), timeout) != REDIS_OK)
            throw std::runtime_error("Redis connection unavailable");
        const auto password = setting("TITANX_REDIS_PASSWORD");
        const auto username = setting("TITANX_REDIS_USERNAME");
        if (!password.empty()) {
            if (username.empty()) command({"AUTH", password});
            else command({"AUTH", username, password});
        }
        if (!database.empty() && database != "0") command({"SELECT", database});
    }

    std::string command(const std::vector<std::string>& args) {
        std::vector<const char*> values;
        std::vector<std::size_t> lengths;
        for (const auto& arg : args) {
            values.push_back(arg.data());
            lengths.push_back(arg.size());
        }
        std::unique_ptr<redisReply, decltype(&freeReplyObject)> result(
            static_cast<redisReply*>(redisCommandArgv(connection_.get(),
                static_cast<int>(values.size()), values.data(), lengths.data())), freeReplyObject);
        if (!result || result->type == REDIS_REPLY_ERROR || !result->str)
            throw std::runtime_error("Redis command failed");
        return {result->str, result->len};
    }

private:
    std::unique_ptr<redisContext, decltype(&redisFree)> connection_{nullptr, redisFree};
};

class Queue {
public:
    explicit Queue(std::string url)
        : url_(std::move(url)), script_(readFile(setting("TITANX_QUEUE_SCRIPT", "backend/src/scheduler/queue.lua"))),
          key_(setting("TITANX_QUEUE_PREFIX", "titanx-load") + ":cpp-v1") {}

    Broker connect() const { return Broker(url_); }

    Json apply(Broker& broker, const std::string& action, const std::string& value = "",
               const std::string& lease = "") const {
        auto result = Json::parse(broker.command({"EVAL", script_, "1", key_, action, value, lease}));
        if (result.contains("run") && result["run"].is_object()) {
            auto& run = result["run"];
            for (const auto* field : {"waiting", "active", "delayed", "events", "history"})
                if (run[field].empty()) run[field] = Json::array();
        }
        return result;
    }

private:
    std::string url_, script_, key_;
};

void work(const Queue& queue, const std::string& name) {
    std::random_device random;
    const auto instance = std::to_string(random()) + "-" + std::to_string(random());
    std::uint64_t sequence = 0;
    while (!stopping) {
        try {
            auto broker = queue.connect();
            while (!stopping) {
                const auto lease = instance + "-" + std::to_string(++sequence);
                auto result = queue.apply(broker, "poll", name, lease);
                if (!result.contains("job")) {
                    std::this_thread::sleep_for(70ms);
                    continue;
                }
                const auto& job = result["job"];
                std::this_thread::sleep_for(std::chrono::milliseconds(job.at("duration").get<int>()));
                queue.apply(broker, "finish", job.at("id").get<std::string>(), lease);
            }
        } catch (const std::exception&) {
            std::this_thread::sleep_for(1s);
        }
    }
}

crow::response json(int status, const Json& value) {
    crow::response response(status, value.dump());
    response.set_header("Content-Type", "application/json");
    return response;
}

crow::response error(int status, const std::string& message) {
    auto response = json(status, {{"error", message}});
    if (status == 429) response.set_header("Retry-After", "2");
    return response;
}

struct DashboardHeaders {
    struct context {};
    void before_handle(crow::request&, crow::response&, context&) {}
    void after_handle(crow::request&, crow::response& response, context&) {
        response.set_header("Content-Security-Policy", "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'");
        response.set_header("X-Content-Type-Options", "nosniff");
        response.set_header("Referrer-Policy", "no-referrer");
        response.set_header("Cache-Control", "no-store");
    }
};

void serve(const Queue* queue) {
    crow::App<DashboardHeaders> app;
    const auto root = setting("TITANX_FRONTEND_DIR", "frontend");
    const std::map<std::string, std::pair<std::string, std::string>> files{
        {"/", {"index.html", "text/html; charset=utf-8"}},
        {"/style.css", {"style.css", "text/css; charset=utf-8"}},
        {"/dashboard.js", {"dashboard.js", "text/javascript; charset=utf-8"}},
        {"/scheduler.mjs", {"scheduler.mjs", "text/javascript; charset=utf-8"}},
        {"/lucide.svg", {"lucide.svg", "image/svg+xml"}},
        {"/load-lab", {"load-lab.html", "text/html; charset=utf-8"}},
        {"/load-lab.mjs", {"load-lab.mjs", "text/javascript; charset=utf-8"}},
    };
    for (const auto& [route, file] : files) {
        app.route_dynamic(route).methods(crow::HTTPMethod::Get, crow::HTTPMethod::Head)(
            [body = readFile(root + "/" + file.first), type = file.second](const crow::request& request) {
                crow::response response(request.method == crow::HTTPMethod::Head ? "" : body);
                response.set_header("Content-Type", type);
                return response;
            });
    }
    CROW_ROUTE(app, "/health")([] { return json(200, {{"status", "ready"}, {"mode", "cpp-scheduler"}}); });
    CROW_ROUTE(app, "/api/load/<string>").methods(crow::HTTPMethod::Get, crow::HTTPMethod::Post)(
        [queue](const crow::request& request, const std::string& route) {
            if (!queue) return error(503, "The Redis load lab is offline.");
            try {
                if (request.method == crow::HTTPMethod::Get && route == "snapshot") {
                    auto broker = queue->connect();
                    return json(200, queue->apply(broker, "snapshot"));
                }
                if (request.method != crow::HTTPMethod::Post)
                    return error(405, "Method unavailable.");
                const auto& origin = request.get_header_value("Origin");
                const auto& host = request.get_header_value("Host");
                if ((!origin.empty() && origin != "http://" + host && origin != "https://" + host) ||
                    request.get_header_value("Sec-Fetch-Site") == "cross-site")
                    return error(403, "Send commands from this dashboard.");
                if (route != "scenario" && route != "command")
                    return error(404, "Route unavailable.");
                const bool preset = route == "scenario";
                const auto* value = request.url_params.get(preset ? "preset" : "source");
                if (!value) return error(400, preset ? "Unknown scenario." : "Unknown source.");
                auto broker = queue->connect();
                const auto result = queue->apply(broker, preset ? "start" : "manual", value);
                const auto status = result.at("code").get<int>();
                if (status == 202) return json(202, {{"status", preset ? "Sending commands." : "Command queued."}});
                if (status == 503) return error(503, "Workers are offline. Start the worker process before sending a preset.");
                if (status == 409) return error(409, "A run is still in progress.");
                if (status == 429) return error(429, "Queue full. Try again in a few seconds.");
                return error(400, preset ? "Unknown scenario." : "Unknown source.");
            } catch (const std::exception&) {
                return error(503, "The queue is unavailable. Retry shortly.");
            }
        });
    app.bindaddr(setting("TITANX_DASHBOARD_HOST", "127.0.0.1"))
        .port(static_cast<std::uint16_t>(std::stoi(setting("TITANX_DASHBOARD_PORT", "4173"))))
        .concurrency(4).run();
}
} // namespace

int main(int argc, char** argv) {
    try {
        auto url = setting("TITANX_REDIS_URL");
        std::unique_ptr<Queue> queue;
        if (!url.empty()) queue = std::make_unique<Queue>(url);
        if (argc > 1 && std::string(argv[1]) == "worker") {
            if (!queue) throw std::runtime_error("Set TITANX_REDIS_URL before starting workers");
            std::signal(SIGINT, [](int) { stopping = 1; });
            std::signal(SIGTERM, [](int) { stopping = 1; });
            std::vector<std::thread> workers;
            for (int i = 1; i <= 4; ++i)
                workers.emplace_back(work, std::cref(*queue), "Worker " + std::to_string(i));
            for (auto& worker : workers) worker.join();
        } else {
            serve(queue.get());
        }
    } catch (const std::exception& failure) {
        std::cerr << failure.what() << '\n';
        return 1;
    }
}
