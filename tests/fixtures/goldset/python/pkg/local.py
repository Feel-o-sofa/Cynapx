from typing import TypeVar

from .store import Repo
from .client import Client

R = TypeVar("R", bound=Repo)


def persist_typed(r: R):
    r.save()


def persist_local():
    items: list[Repo] = []
    for r in items:
        r.save()


def first_client(cs: list[Client]):
    cs[0].configure()


class Service:
    def __init__(self, repo: Repo):
        self.repo = repo

    def run(self):
        self.repo.save()
