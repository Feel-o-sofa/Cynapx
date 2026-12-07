#pragma once
#include <string>

namespace gold {

std::string configure();

class Client {
public:
    std::string configure();
    std::string run();
};

}
