<?php

namespace Gold;

class Main
{
    private Repo $repo;
    private Client $client;

    public function __construct(Repo $repo)
    {
        $this->repo = $repo;
        $this->client = new Client();
    }

    public function useClient(Client $c): void
    {
        $c->configure();
        configure();
        Util::log(Util::format(Util::factorial(5)));
    }

    public function viaLocal(): void
    {
        $other = new Client();
        $other->run();
    }

    public function viaField(): void
    {
        $this->client->run();
        $this->repo->save();
    }

    public function shutdown(): void
    {
        error_log("bye");
    }
}
