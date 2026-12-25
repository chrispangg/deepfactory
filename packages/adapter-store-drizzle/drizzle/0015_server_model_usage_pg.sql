-- What the server's own model requests used, for scores and for choices between stages and approvals

CREATE TABLE IF NOT EXISTS server_model_usage (
  work_id TEXT PRIMARY KEY,
  tokens BIGINT NOT NULL,
  cost_usd DOUBLE PRECISION NOT NULL
);
