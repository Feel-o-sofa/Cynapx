<?php

namespace Gold;

interface Repo
{
    public function save(): void;
}

class Base
{
    public function setup(): void
    {
        Util::log("setup");
    }
}

class FileRepo extends Base implements Repo
{
    public function save(): void
    {
    }

    public function setup(): void
    {
        parent::setup();
    }
}
