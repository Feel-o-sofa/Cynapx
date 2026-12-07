#include <iostream>
#include <vector>
#include "client.h"
#include "repo.h"
#include "util.h"

namespace gold {

void useClient(Client& c) {
    c.configure();
    configure();
    log(format(factorial(5)));
}

void viaLocal() {
    Client other;
    other.run();
}

void viaPointer(Repo* r) {
    r->save();
}

void viaList(const std::vector<Client>& cs) {
    for (const auto& c : cs) {
        c.configure();
    }
}

void shutdown() {
    std::cout << "bye" << std::endl;
}

}
