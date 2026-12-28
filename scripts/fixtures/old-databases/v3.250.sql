CREATE TABLE app_state (
      key TEXT PRIMARY KEY,
      data_json TEXT NOT NULL
    );
CREATE TABLE cost_items (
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
CREATE TABLE cost_months (
      book TEXT NOT NULL,
      kind TEXT NOT NULL,
      month TEXT NOT NULL,
      amount REAL NOT NULL CHECK(amount > 0),
      updated_at TEXT NOT NULL,
      PRIMARY KEY(book, kind, month)
    );
CREATE TABLE customers (
      name TEXT PRIMARY KEY,
      country TEXT NOT NULL DEFAULT '',
      email TEXT NOT NULL DEFAULT '',
      contact TEXT NOT NULL DEFAULT '',
      updated_at TEXT NOT NULL DEFAULT '',
      data_json TEXT NOT NULL
    );
CREATE TABLE laicai_sync_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE laicai_sync_orders (
      id TEXT PRIMARY KEY,
      state TEXT NOT NULL,
      num TEXT NOT NULL DEFAULT '',
      client TEXT NOT NULL DEFAULT '',
      in_laicai TEXT NOT NULL DEFAULT '',
      hash TEXT NOT NULL DEFAULT '',
      result TEXT NOT NULL DEFAULT '{}',
      answer TEXT NOT NULL DEFAULT '{}',
      files TEXT NOT NULL DEFAULT '{}',
      todo INTEGER NOT NULL DEFAULT 0,
      tries INTEGER NOT NULL DEFAULT 0,
      next_try INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL DEFAULT 0
    );
CREATE TABLE metadata (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
CREATE TABLE my_task_columns (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      position INTEGER NOT NULL DEFAULT 0
    );
CREATE TABLE my_tasks (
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
    , due_time TEXT NOT NULL DEFAULT '', repeat TEXT NOT NULL DEFAULT '', priority INTEGER NOT NULL DEFAULT 0, subtasks TEXT NOT NULL DEFAULT '[]', back_to TEXT NOT NULL DEFAULT '', repeat_on TEXT NOT NULL DEFAULT '');
CREATE TABLE notification_deliveries (
      order_id TEXT PRIMARY KEY REFERENCES orders(id) ON DELETE CASCADE,
      channel TEXT NOT NULL DEFAULT 'feishu_group',
      status TEXT NOT NULL CHECK(status IN ('sending','sent','failed')),
      idempotency_key TEXT NOT NULL,
      started_at TEXT NOT NULL DEFAULT '',
      sent_at TEXT NOT NULL DEFAULT '',
      message_id TEXT NOT NULL DEFAULT '',
      last_error TEXT NOT NULL DEFAULT '',
      updated_at TEXT NOT NULL DEFAULT ''
    , error_kind TEXT NOT NULL DEFAULT '', sent_fields TEXT NOT NULL DEFAULT '');
CREATE TABLE orders (
      id TEXT PRIMARY KEY,
      bucket TEXT NOT NULL CHECK(bucket IN ('orders','trashOrders','deletedOrders')),
      position INTEGER NOT NULL,
      num TEXT NOT NULL DEFAULT '',
      client TEXT NOT NULL DEFAULT '',
      country TEXT NOT NULL DEFAULT '',
      order_month TEXT NOT NULL DEFAULT '',
      stage TEXT NOT NULL DEFAULT '',
      amount REAL NOT NULL DEFAULT 0,
      paid_amount REAL NOT NULL DEFAULT 0,
      currency TEXT NOT NULL DEFAULT 'USD',
      tracking_number TEXT NOT NULL DEFAULT '',
      carrier TEXT NOT NULL DEFAULT '',
      updated_at TEXT NOT NULL DEFAULT '',
      data_json TEXT NOT NULL
    );
CREATE TABLE subscription_deletions (
      id TEXT PRIMARY KEY,
      deleted_version TEXT NOT NULL,
      deleted_at INTEGER NOT NULL
    );
CREATE TABLE subscription_settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
CREATE TABLE subscriptions (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      note TEXT NOT NULL DEFAULT '',
      amount REAL NOT NULL CHECK(amount > 0),
      currency TEXT NOT NULL CHECK(currency IN ('CNY','USD','TRY')),
      cycle_months INTEGER NOT NULL,
      start_date TEXT NOT NULL,
      category TEXT NOT NULL,
      color TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL CHECK(status IN ('active','cancelled')),
      ends_on TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      extra_json TEXT NOT NULL DEFAULT '{}'
    , cycle_unit TEXT NOT NULL DEFAULT 'month', cycle_anchor_day INTEGER NOT NULL DEFAULT 0, payment_method TEXT NOT NULL DEFAULT '', provider TEXT NOT NULL DEFAULT '', auto_renew INTEGER NOT NULL DEFAULT 1, price_changes_json TEXT NOT NULL DEFAULT '[]', stop_on TEXT NOT NULL DEFAULT '', terms_json TEXT NOT NULL DEFAULT '[]', renewed_through TEXT NOT NULL DEFAULT '', icon_image TEXT NOT NULL DEFAULT '');
CREATE TABLE tracking_lookups (
      id TEXT PRIMARY KEY,
      position INTEGER NOT NULL,
      tracking_number TEXT NOT NULL DEFAULT '',
      carrier TEXT NOT NULL DEFAULT '',
      updated_at TEXT NOT NULL DEFAULT '',
      data_json TEXT NOT NULL
    );
CREATE TABLE whatsapp_conversations (
      account TEXT NOT NULL, chat_id TEXT NOT NULL, customer TEXT NOT NULL,
      title TEXT NOT NULL DEFAULT '', updated_at TEXT NOT NULL,
      PRIMARY KEY(account, chat_id)
    );
CREATE TABLE whatsapp_messages (
      seq INTEGER PRIMARY KEY AUTOINCREMENT, account TEXT NOT NULL, chat_id TEXT NOT NULL,
      message_id TEXT NOT NULL, direction TEXT NOT NULL, timestamp TEXT NOT NULL,
      text TEXT NOT NULL, kind TEXT NOT NULL, captured_at TEXT NOT NULL,
      UNIQUE(account, chat_id, message_id)
    );
CREATE INDEX idx_customers_contact ON customers(contact);
CREATE INDEX idx_customers_email ON customers(email);
CREATE INDEX idx_orders_bucket_position ON orders(bucket, position);
CREATE INDEX idx_orders_client ON orders(client);
CREATE INDEX idx_orders_month ON orders(order_month);
CREATE INDEX idx_orders_stage ON orders(stage);
CREATE INDEX idx_orders_tracking ON orders(tracking_number);
CREATE UNIQUE INDEX idx_orders_unique_num ON orders(num) WHERE num <> '';
CREATE INDEX idx_tracking_number ON tracking_lookups(tracking_number);
CREATE INDEX whatsapp_by_customer ON whatsapp_conversations(customer);
CREATE INDEX whatsapp_messages_chat ON whatsapp_messages(account, chat_id, seq);
INSERT INTO "app_state" VALUES('doneTasks', '{"follow:o1":true}');
INSERT INTO "app_state" VALUES('paymentMethods', '["自定义收款A"]');
INSERT INTO "cost_items" VALUES('cost-fixed-0001', 'platform', 'base', 'total', 'Cost 1', 29800.0, '2026-01-01', '2026-12-31', '', '', '', 0, '2026-12-28T12:39:48.058Z', '2026-12-28T12:39:48.058Z');
INSERT INTO "cost_items" VALUES('cost-fixed-0002', 'platform', 'top', 'total', '顶展', 29800.0, '2026-01-01', '2026-12-31', '', '', '2026-01-05', 120, '2026-12-28T12:39:48.059Z', '2026-12-28T12:39:48.059Z');
INSERT INTO "cost_items" VALUES('cost-fixed-0003', 'company', 'rent', 'month', 'Cost 3', 29800.0, '2026-01-01', '2026-12-31', '', '', '', 0, '2026-12-28T12:39:48.061Z', '2026-12-28T12:39:48.061Z');
INSERT INTO "cost_months" VALUES('platform', 'ad', '2026-03', 1234.5, '2026-12-28T12:39:48.062Z');
INSERT INTO "customers" VALUES('Alice Baker', 'US', 'alice@example.com', '', '', '{"client":"Alice Baker","country":"US","email":"alice@example.com","phone":"+1 555 010 0100"}');
INSERT INTO "customers" VALUES('Bob Lee', '', '', '', '', '{"client":"Bob Lee","phone":"15550100200"}');
INSERT INTO "customers" VALUES('Zoë Ünal', '', '', '', '', '{"client":"Zoë Ünal","note":"İstanbul"}');
INSERT INTO "laicai_sync_meta" VALUES('mode', 'on');
INSERT INTO "metadata" VALUES('schema_version', '1');
INSERT INTO "metadata" VALUES('app', 'trade-order-system');
INSERT INTO "metadata" VALUES('payload_version', '1');
INSERT INTO "metadata" VALUES('exported_at', '2026-12-28T12:39:48.030Z');
INSERT INTO "metadata" VALUES('revision', '2');
INSERT INTO "metadata" VALUES('last_saved_at', '2026-12-28T12:39:48.031Z');
INSERT INTO "metadata" VALUES('migrated_at', '2026-12-28T12:39:47.965Z');
INSERT INTO "metadata" VALUES('initialized', '1');
INSERT INTO "metadata" VALUES('migration_source', '/tmp/old-database-uCn5AD/app/trade-order-data.json');
INSERT INTO "metadata" VALUES('migration_archive', '');
INSERT INTO "metadata" VALUES('migration_counts', '{"orders":3,"trashOrders":0,"deletedOrders":0,"customers":3,"trackingLookups":0}');
INSERT INTO "metadata" VALUES('database_id', '1b598596-7dbb-4768-9b41-4bb5656cfa06');
INSERT INTO "metadata" VALUES('last_save_id', '');
INSERT INTO "metadata" VALUES('last_save_result', '');
INSERT INTO "my_task_columns" VALUES('todo', '待开始', 0);
INSERT INTO "my_task_columns" VALUES('doing', '进行中', 1);
INSERT INTO "my_tasks" VALUES('task-fixed-0001', 'Task 1', '', '2026-01-31', '', 0, 'todo', 0, '', '2026-12-28T12:39:48.068Z', '2026-12-28T12:39:48.068Z', '', '', 0, '[]', '', '');
INSERT INTO "my_tasks" VALUES('task-fixed-0002', 'Task 2', 'n', '', '工作', 0, 'done', 0, '2026-12-28T12:39:48.070Z', '2026-12-28T12:39:48.070Z', '2026-12-28T12:39:48.070Z', '', '', 0, '[]', '', '');
INSERT INTO "my_tasks" VALUES('task-fixed-0003', 'Task 3', '', '2026-02-28', '', 1, 'todo', 1, '', '2026-12-28T12:39:48.072Z', '2026-12-28T12:39:48.072Z', '09:30', 'monthly', 3, '[{"id":"step-0001","title":"一","done":true}]', '', '');
INSERT INTO "notification_deliveries" VALUES('o1', 'feishu_group', 'sent', 'key-1', '', '2026-05-04T00:00:00.000Z', 'om_1', '', '', '', '');
INSERT INTO "orders" VALUES('o1', 'orders', 0, 'K26050101', 'Alice Baker', '🇺🇸 美国 United States', '2026-05', 'production', 1000.0, 300.0, 'USD', '', '', '2026-05-04 10:20', '{"id":"o1","num":"K26050101","client":"Alice Baker","country":"🇺🇸 美国 United States","currency":"USD","stage":"production","orderType":"定金订单","orderMonth":"2026-05","amount":1000,"paidAmount":300,"depositAmount":300,"createdAt":"2026-05-03","updated":"2026-05-04 10:20","logs":[{"time":"2026-05-03 10:00","text":"新建订单"}],"attachments":[{"name":"pay.png","fileUrl":"/attachments/o1/pay.png","time":"2026-05-03 10:00"}]}');
INSERT INTO "orders" VALUES('o2', 'orders', 1, 'K26050102', 'Bob Lee', '🇺🇸 美国 United States', '2026-05', 'shipment', 99.995, 99.995, 'USD', '1234567890', 'DHL', '2026-05-04 10:20', '{"id":"o2","num":"K26050102","client":"Bob Lee","country":"🇺🇸 美国 United States","currency":"USD","stage":"shipment","orderType":"定金订单","orderMonth":"2026-05","amount":99.995,"paidAmount":99.995,"depositAmount":300,"createdAt":"2026-05-03","updated":"2026-05-04 10:20","logs":[{"time":"2026-05-03 10:00","text":"新建订单"}],"attachments":[],"trackingNumber":"1234567890","carrier":"DHL"}');
INSERT INTO "orders" VALUES('o3', 'orders', 2, '', 'No Profile', '🇺🇸 美国 United States', '2026-05', 'production', 0.0, 0.0, 'USD', '', '', '2026-05-04 10:20', '{"id":"o3","num":"","client":"No Profile","country":"🇺🇸 美国 United States","currency":"USD","stage":"production","orderType":"定金订单","orderMonth":"2026-05","amount":0,"paidAmount":0,"depositAmount":300,"createdAt":"2026-05-03","updated":"2026-05-04 10:20","logs":[{"time":"2026-05-03 10:00","text":"新建订单"}],"attachments":[],"isDraft":true}');
INSERT INTO "orders" VALUES('o4', 'trashOrders', 0, 'K26040101', 'Bob Lee', '🇺🇸 美国 United States', '2026-05', 'production', 1000.0, 300.0, 'USD', '', '', '2026-05-04 10:20', '{"id":"o4","num":"K26040101","client":"Bob Lee","country":"🇺🇸 美国 United States","currency":"USD","stage":"production","orderType":"定金订单","orderMonth":"2026-05","amount":1000,"paidAmount":300,"depositAmount":300,"createdAt":"2026-05-03","updated":"2026-05-04 10:20","logs":[{"time":"2026-05-03 10:00","text":"新建订单"}],"attachments":[]}');
INSERT INTO "orders" VALUES('o5', 'deletedOrders', 0, 'K26030101', 'Bob Lee', '🇺🇸 美国 United States', '2026-05', 'production', 1000.0, 300.0, 'USD', '', '', '2026-05-04 10:20', '{"id":"o5","num":"K26030101","client":"Bob Lee","country":"🇺🇸 美国 United States","currency":"USD","stage":"production","orderType":"定金订单","orderMonth":"2026-05","amount":1000,"paidAmount":300,"depositAmount":300,"createdAt":"2026-05-03","updated":"2026-05-04 10:20","logs":[{"time":"2026-05-03 10:00","text":"新建订单"}],"attachments":[]}');
INSERT INTO "subscription_settings" VALUES('last_write_at', '2026-12-28T12:39:48.049Z');
INSERT INTO "subscription_settings" VALUES('usd_cny_rate', '7.1');
INSERT INTO "subscription_settings" VALUES('wallets', '{"支付宝":{"balance":12.5,"currency":"CNY","asOf":"2026-05-01"}}');
INSERT INTO "subscriptions" VALUES('sub-fixed-0001', 'Renewal 1', '', 12.34, 'USD', 1, '2026-01-31', '软件', '#336699', 'active', '', '2026-12-28T12:39:48.043Z', '2026-12-28T12:39:48.043Z', '{}', 'month', 0, '', '', 1, '[]', '', '[]', '', '');
INSERT INTO "subscriptions" VALUES('sub-fixed-0002', 'Renewal 2', 'n', 12.34, 'CNY', 12, '2026-01-31', 'AI', '#336699', 'active', '', '2026-12-28T12:39:48.045Z', '2026-12-28T12:39:48.045Z', '{"10":2,"b":1}', 'month', 0, '支付宝', 'P', 0, '[]', '', '[]', '2026-12-28', '');
INSERT INTO "subscriptions" VALUES('sub-fixed-0003', 'Renewal 3', '', 12.34, 'USD', 1, '2026-01-31', '软件', '#336699', 'cancelled', '2026-03-31', '2026-12-28T12:39:48.047Z', '2026-12-28T12:39:48.047Z', '{}', 'month', 0, '', '', 1, '[{"from":"2026-02-28","amount":9.99,"once":false}]', '', '[]', '', '');
INSERT INTO "subscriptions" VALUES('sub-fixed-0004', 'Renewal 4', '', 12.34, 'TRY', 1, '2026-01-31', '软件', '#336699', 'active', '', '2026-12-28T12:39:48.049Z', '2026-12-28T12:39:48.049Z', '{}', 'month', 0, '', '', 1, '[]', '', '[{"startDate":"2026-01-01","until":"2026-01-31","amount":5,"currency":"USD","cycleUnit":"day","cycleCount":30,"priceChanges":[],"paymentMethod":"","category":"AI"}]', '', '');
INSERT INTO "tracking_lookups" VALUES('look1', 0, '1234567890', 'DHL', '2026-05-05 09:00', '{"id":"look1","trackingNumber":"1234567890","carrier":"DHL","checkedAt":"2026-05-05 09:00"}');
INSERT INTO "whatsapp_conversations" VALUES('me@c.us', '15550100100@c.us', 'Alice Baker', 'Alice', '2026-12-28T12:39:48.155Z');
INSERT INTO "whatsapp_messages" VALUES(1, 'me@c.us', '15550100100@c.us', 'm1', 'in', '10:00', 'hello', 'text', '2026-12-28T12:39:48.155Z');
