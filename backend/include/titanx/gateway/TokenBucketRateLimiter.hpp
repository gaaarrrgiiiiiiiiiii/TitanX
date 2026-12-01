#pragma once
#include <atomic>
#include <chrono>
#include <cstdint>
#include <mutex>
#include <string>
#include <unordered_map>

namespace titanx {
class TokenBucketRateLimiter {
public:
    bool tryAcquire(const std::string& accountId, const std::string& endpoint);
    uint64_t totalLimited() const { return limited_.load(); }

private:
    struct Bucket {
        double tokens;
        std::chrono::steady_clock::time_point updated;
    };
    std::unordered_map<std::string, Bucket> buckets_;
    std::mutex mutex_;
    std::atomic<uint64_t> limited_{0};
};
} // namespace titanx
