<?php

namespace Gold;

function configure(): string
{
    return "free";
}

class Client
{
    public function configure(): string
    {
        return Util::format(1);
    }

    public function run(): string
    {
        return $this->configure();
    }
}
