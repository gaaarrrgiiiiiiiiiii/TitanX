#pragma once
#include <string>
#include <vector>

namespace titanx {

struct JwtClaims {
    std::string accountId;
    std::vector<std::string> permissions;
    bool valid = false;
};

class JwtTokenService {
public:
    JwtTokenService();
    bool enabled() const { return !signingSecret_.empty(); }
    std::string generateAccessToken(const std::string& accountId,
                                    const std::vector<std::string>& permissions);
    JwtClaims validateAndExtract(const std::string& token);
private:
    std::string signingSecret_;
};

} // namespace titanx
