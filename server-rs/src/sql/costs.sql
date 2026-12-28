
    CREATE TABLE IF NOT EXISTS cost_items (
      id TEXT PRIMARY KEY,
      book TEXT NOT NULL,
      kind TEXT NOT NULL,
      per TEXT NOT NULL DEFAULT 'total',
      name TEXT NOT NULL,
      amount REAL NOT NULL CHECK(amount > 0),
      starts_on TEXT NOT NULL,
      ends_on TEXT NOT NULL,
      paid_on TEXT NOT NULL DEFAULT '',
      note TEXT NOT NULL DEFAULT '',
      auction_on TEXT NOT NULL DEFAULT '',
      clicks INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS cost_months (
      book TEXT NOT NULL,
      kind TEXT NOT NULL,
      month TEXT NOT NULL,
      amount REAL NOT NULL CHECK(amount > 0),
      updated_at TEXT NOT NULL,
      PRIMARY KEY(book, kind, month)
    );
  