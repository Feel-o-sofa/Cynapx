#include "util.h"

namespace gold {

std::string format(int n) {
    return "#" + std::to_string(n);
}

void log(const std::string& msg) {
}

int factorial(int n) {
    return n <= 1 ? 1 : n * factorial(n - 1);
}

}
