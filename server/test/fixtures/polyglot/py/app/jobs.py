import os
from .models import connect


class Worker:
    def __init__(self):
        self.repo = connect(os.environ["DB_URL"])

    def drain(self):
        token = os.environ["DRAIN_TOKEN"]
        return token


def run_jobs():
    return Worker()
