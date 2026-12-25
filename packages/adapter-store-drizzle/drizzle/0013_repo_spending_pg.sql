-- What each repo's own factory spent on models, for its daily limit

CREATE TABLE IF NOT EXISTS repo_spending (
  repo TEXT NOT NULL,
  day DATE NOT NULL,
  cost_usd DOUBLE PRECISION NOT NULL,
  PRIMARY KEY (repo, day)
);
