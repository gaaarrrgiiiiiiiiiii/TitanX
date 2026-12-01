#include "titanx/gateway/JwtTokenService.hpp"
#include <jwt-cpp/jwt.h>
#include <cstdlib>
#include <sstream>
#include <stdexcept>

namespace titanx {

JwtTokenService::JwtTokenService() {
    const auto* key = std::getenv("TITANX_JWT_SECRET");
    if (key && *key) {
        signingSecret_ = key;
        if (signingSecret_.size() < 32)
            throw std::invalid_argument("TITANX_JWT_SECRET must be at least 32 bytes");
    }
}

std::string JwtTokenService::generateAccessToken(const std::string& accountId,
                                               const std::vector<std::string>& permissions) {
    if (!enabled()) throw std::logic_error("JWT issuance disabled");
    const auto now = std::chrono::system_clock::now();
    std::string scopes;
    for (const auto& scope : permissions) {
        if (!scopes.empty()) scopes += ',';
        scopes += scope;
    }
    return jwt::create()
        .set_issuer("titanx").set_audience("titanx-api").set_type("at+jwt").set_subject(accountId)
        .set_payload_claim("permissions", jwt::claim(scopes))
        .set_issued_at(now).set_expires_at(now + std::chrono::minutes(15))
        .sign(jwt::algorithm::hs256{signingSecret_});
}

JwtClaims JwtTokenService::validateAndExtract(const std::string& token) {
    if (!enabled() || token.size() > 8192) return {};
    try {
        auto decoded = jwt::decode(token);
        jwt::verify().allow_algorithm(jwt::algorithm::hs256{signingSecret_})
            .with_issuer("titanx").with_audience("titanx-api").verify(decoded);
        if (!decoded.has_type() || decoded.get_type() != "at+jwt" ||
            !decoded.has_expires_at() || decoded.get_expires_at() <= std::chrono::system_clock::now())
            return {};
        JwtClaims claims;
        claims.accountId = decoded.get_subject();
        if (claims.accountId.empty()) return {};
        std::istringstream scopes(decoded.get_payload_claim("permissions").as_string());
        std::string scope;
        while (std::getline(scopes, scope, ',')) if (!scope.empty()) claims.permissions.push_back(scope);
        claims.valid = true;
        return claims;
    } catch (const std::exception&) {
        return {};
    }
}

} // namespace titanx
