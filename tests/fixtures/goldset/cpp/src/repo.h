#pragma once

namespace gold {

class Repo {
public:
    virtual ~Repo() = default;
    virtual void save() = 0;
};

class Base {
public:
    virtual void setup();
};

class FileRepo : public Base, public Repo {
public:
    void save() override;
    void setup() override;
};

}
