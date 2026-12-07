#pragma once
#include "client.h"
#include "repo.h"

namespace gold {

class Service {
public:
    explicit Service(Repo* repo);
    void serve();

private:
    Repo* repo_;
    Client client_;
};

}
