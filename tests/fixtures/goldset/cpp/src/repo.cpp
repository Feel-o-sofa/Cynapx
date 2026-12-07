#include "repo.h"
#include "util.h"

namespace gold {

void Base::setup() {
    log("setup");
}

void FileRepo::save() {
}

void FileRepo::setup() {
    Base::setup();
}

}
