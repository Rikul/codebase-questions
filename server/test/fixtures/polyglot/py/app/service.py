import requests
from .models import Repo, connect as open_db


class Service(Repo):
    def profile(self, user_id):
        user = self.find_or_fail(user_id)
        return requests.get(f"https://example.com/{user}")


def main():
    svc = Service(open_db("sqlite://"))
    return svc.profile(1)
