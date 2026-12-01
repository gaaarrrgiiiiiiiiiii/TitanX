#include "titanx/gateway/TokenBucketRateLimiter.hpp"
#include <algorithm>

namespace titanx {
bool TokenBucketRateLimiter::tryAcquire(const std::string& accountId,
                                        const std::string& endpoint) {
    const double capacity = endpoint == "login" ? 10 : 100;
    const double refill = endpoint == "login" ? 2 : 100;
    std::lock_guard lock(mutex_);
    const auto now = std::chrono::steady_clock::now();
    auto& bucket = buckets_.try_emplace(accountId + ":" + endpoint, Bucket{capacity, now}).first->second;
    auto elapsed = std::chrono::duration<double>(now - bucket.updated).count();
    bucket.tokens = std::min(capacity, bucket.tokens + elapsed * refill);
    bucket.updated = now;
    if (bucket.tokens < 1) {
        ++limited_;
        return false;
    }
    --bucket.tokens;
    return true;
}
} // namespace titanx
