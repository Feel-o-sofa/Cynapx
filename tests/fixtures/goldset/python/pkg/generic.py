from .store import Repo
from .client import Client


def persist_all(rs: list[Repo]):
    for r in rs:
        r.save()


def configure_all(cs: list[Client]):
    for c in cs:
        c.configure()
