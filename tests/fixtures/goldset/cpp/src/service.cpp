#include "service.h"

namespace gold {

Service::Service(Repo* repo) : repo_(repo) {}

void Service::serve() {
    repo_->save();
    client_.run();
    this->client_.configure();
}

}
