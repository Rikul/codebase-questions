from flask import Flask
from .models import connect

app = Flask(__name__)


@app.get("/users")
def list_users():
    return connect("x")
