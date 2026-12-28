
    CREATE TABLE IF NOT EXISTS whatsapp_conversations (
      account TEXT NOT NULL, chat_id TEXT NOT NULL, customer TEXT NOT NULL,
      title TEXT NOT NULL DEFAULT '', updated_at TEXT NOT NULL,
      PRIMARY KEY(account, chat_id)
    );
    CREATE INDEX IF NOT EXISTS whatsapp_by_customer ON whatsapp_conversations(customer);
    CREATE TABLE IF NOT EXISTS whatsapp_messages (
      seq INTEGER PRIMARY KEY AUTOINCREMENT, account TEXT NOT NULL, chat_id TEXT NOT NULL,
      message_id TEXT NOT NULL, direction TEXT NOT NULL, timestamp TEXT NOT NULL,
      text TEXT NOT NULL, kind TEXT NOT NULL, captured_at TEXT NOT NULL,
      UNIQUE(account, chat_id, message_id)
    );
    CREATE INDEX IF NOT EXISTS whatsapp_messages_chat ON whatsapp_messages(account, chat_id, seq);
  