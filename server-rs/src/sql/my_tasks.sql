
    CREATE TABLE IF NOT EXISTS my_tasks (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      note TEXT NOT NULL DEFAULT '',
      due_on TEXT NOT NULL DEFAULT '',
      category TEXT NOT NULL DEFAULT '',
      important INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL,
      position INTEGER NOT NULL DEFAULT 0,
      done_at TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS my_task_columns (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      position INTEGER NOT NULL DEFAULT 0
    );
  