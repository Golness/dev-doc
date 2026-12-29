CREATE TABLE IF NOT EXISTS agent_jobs (
    ordinal INTEGER PRIMARY KEY,
    id TEXT UNIQUE NOT NULL,
    scope TEXT NOT NULL,
    state TEXT NOT NULL,
    body TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS agent_queue ON agent_jobs(scope, state, ordinal);
CREATE TABLE IF NOT EXISTS agent_events (
    job TEXT NOT NULL,
    seq INTEGER NOT NULL,
    attempt INTEGER NOT NULL,
    phase TEXT NOT NULL,
    step INTEGER,
    PRIMARY KEY(job, seq)
);
CREATE TABLE IF NOT EXISTS agent_commands (
    scope TEXT NOT NULL,
    kind TEXT NOT NULL,
    key TEXT NOT NULL,
    fingerprint TEXT NOT NULL,
    job TEXT NOT NULL,
    revision INTEGER NOT NULL,
    PRIMARY KEY(scope, kind, key)
);
CREATE TABLE IF NOT EXISTS agent_receipts (
    job TEXT NOT NULL,
    revision INTEGER NOT NULL,
    body TEXT NOT NULL,
    PRIMARY KEY(job, revision)
);
CREATE TABLE IF NOT EXISTS agent_runs (
    digest TEXT PRIMARY KEY,
    job TEXT NOT NULL,
    attempt INTEGER NOT NULL,
    step INTEGER NOT NULL,
    receipt TEXT
);

CREATE TABLE IF NOT EXISTS solution_runs (
    job TEXT PRIMARY KEY,
    target TEXT NOT NULL,
    candidate TEXT,
    intent TEXT,
    reviewed INTEGER NOT NULL DEFAULT 0,
    expires INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS solution_target ON solution_runs(target);

CREATE TABLE IF NOT EXISTS planning_inputs (
    scope TEXT NOT NULL, target TEXT NOT NULL, version TEXT NOT NULL,
    PRIMARY KEY(scope, target)
);
CREATE TABLE IF NOT EXISTS coding_plans (
    scope TEXT NOT NULL, target TEXT NOT NULL, revision INTEGER NOT NULL,
    confirmed INTEGER, body TEXT NOT NULL,
    PRIMARY KEY(scope, target, revision)
);

CREATE TABLE IF NOT EXISTS coding_runs (
    job TEXT PRIMARY KEY REFERENCES agent_jobs(id),
    target TEXT NOT NULL,
    snapshot TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS coding_target ON coding_runs(target);
CREATE TABLE IF NOT EXISTS coding_checkpoints (
    job TEXT NOT NULL REFERENCES coding_runs(job),
    position INTEGER NOT NULL,
    digest TEXT NOT NULL,
    patch TEXT NOT NULL,
    PRIMARY KEY(job, position)
);
CREATE TABLE IF NOT EXISTS review_pages (
    run TEXT NOT NULL REFERENCES coding_runs(job), version INTEGER NOT NULL,
    body TEXT NOT NULL, PRIMARY KEY(run, version)
);
CREATE TABLE IF NOT EXISTS review_jobs (
    job TEXT PRIMARY KEY REFERENCES agent_jobs(id), run TEXT NOT NULL REFERENCES coding_runs(job),
    version INTEGER NOT NULL, issue INTEGER NOT NULL, reference TEXT NOT NULL,
    backend TEXT NOT NULL, policy TEXT NOT NULL, stamp TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS review_by_run ON review_jobs(run, version);
CREATE TABLE IF NOT EXISTS delivery_state(
 scope TEXT NOT NULL, target TEXT NOT NULL, body TEXT NOT NULL,
 PRIMARY KEY(scope,target)
);
