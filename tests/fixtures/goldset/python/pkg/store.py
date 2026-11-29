from abc import ABC, abstractmethod


class Repo(ABC):
    @abstractmethod
    def save(self):
        ...


class FileRepo(Repo):
    def save(self):
        pass


def persist(r: Repo):
    r.save()
