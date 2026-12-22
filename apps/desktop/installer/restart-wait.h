// Elapsed milliseconds count from the launch request, including installer cleanup.
#pragma once
#include <cstdint>

namespace restart_status {
struct RestartWait {
    static constexpr std::uint64_t limit = 90000;
    std::uint64_t nextCheck = 45000;
    unsigned missing = 0;

    static bool Expired(std::uint64_t elapsed) { return elapsed >= limit; }

    std::uint32_t Delay(std::uint64_t elapsed) const {
        if (elapsed >= nextCheck) return 0;
        return static_cast<std::uint32_t>(nextCheck - elapsed);
    }

    // A relaunch can briefly leave no process. An unreadable snapshot cannot confirm absence.
    bool ProcessGone(int result, std::uint64_t elapsed) {
        nextCheck = elapsed + 1000;
        if (nextCheck > limit) nextCheck = limit;
        if (result == 1) ++missing;
        else missing = 0;
        return missing >= 3;
    }
};
}
