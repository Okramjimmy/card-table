CREATE TABLE IF NOT EXISTS users (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  username   TEXT NOT NULL UNIQUE COLLATE NOCASE,
  name       TEXT NOT NULL,
  pass_hash  TEXT NOT NULL,
  salt       TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  user_id    INTEGER NOT NULL REFERENCES users(id),
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);

-- A "table" = one game session hosted by one user
CREATE TABLE IF NOT EXISTS tables (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  name       TEXT NOT NULL,
  host_id    INTEGER NOT NULL REFERENCES users(id),
  status     TEXT NOT NULL DEFAULT 'open',      -- open | closed
  decks      INTEGER NOT NULL DEFAULT 1,
  jokers     INTEGER NOT NULL DEFAULT 0,
  allow_draw INTEGER NOT NULL DEFAULT 1,
  round      INTEGER NOT NULL DEFAULT 1,        -- bumps on every reshuffle
  created_at INTEGER NOT NULL,
  closed_at  INTEGER
);

CREATE TABLE IF NOT EXISTS table_players (
  table_id  INTEGER NOT NULL REFERENCES tables(id),
  user_id   INTEGER NOT NULL REFERENCES users(id),
  joined_at INTEGER NOT NULL,
  PRIMARY KEY (table_id, user_id)
);

-- Full record of every shuffled deck. pos = position in the shuffled deck.
-- state: deck -> hand -> table -> discard
CREATE TABLE IF NOT EXISTS game_cards (
  table_id INTEGER NOT NULL,
  round    INTEGER NOT NULL,
  pos      INTEGER NOT NULL,
  card     TEXT NOT NULL,
  owner_id INTEGER,
  state    TEXT NOT NULL DEFAULT 'deck',
  moved_at INTEGER,
  PRIMARY KEY (table_id, round, pos)
);
CREATE INDEX IF NOT EXISTS idx_cards_state ON game_cards (table_id, round, state, owner_id);

CREATE TABLE IF NOT EXISTS events (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  table_id   INTEGER NOT NULL,
  round      INTEGER NOT NULL,
  user_id    INTEGER,
  type       TEXT NOT NULL,
  text       TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_events_table ON events (table_id, id);

CREATE TABLE IF NOT EXISTS messages (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  table_id   INTEGER NOT NULL,
  user_id    INTEGER NOT NULL,
  body       TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_messages_table ON messages (table_id, id);
