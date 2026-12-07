#include "client.h"
#include "util.h"

namespace gold {

std::string configure() {
    return "free";
}

std::string Client::configure() {
    return format(1);
}

std::string Client::run() {
    return this->configure();
}

}
