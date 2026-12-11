package com.acme;

import com.acme.Repo;

public class Api {
  private Repo repo = new Repo();

  public String handle(String id) {
    return this.validate(repo.load(id));
  }

  private String validate(String s) { return s; }
}
