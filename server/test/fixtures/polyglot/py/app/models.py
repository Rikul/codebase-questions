class Repo:
    def __init__(self, db):
        self.db = db

    def find(self, user_id):
        return self.db.get(user_id)

    def find_or_fail(self, user_id):
        found = self.find(user_id)
        if not found:
            raise KeyError(user_id)
        return found


def connect(url):
    return Repo(url)
