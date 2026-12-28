//! WhatsApp chats the Chrome extension brought over (whatsapp-store.js): which chat belongs to which customer, and the messages.
//! Both the server and the extension's host program (whatsapp_host.rs) work on these tables.
use crate::db::{Db, Row};
use crate::error::{Error, Result};
use crate::js::{JsStr, Maybe, Obj, Value, date, json, number};
use crate::store_fields::{Field, fail, transaction};
use crate::{obj, regex, text};

const SCHEMA: &str = include_str!("sql/whatsapp.sql");
const DIRECTIONS: [&str; 2] = ["in", "out"];
const KINDS: [&str; 7] = ["text", "image", "video", "audio", "file", "sticker", "other"];
const MAX_FOUND: usize = 30;

/// The length counts before the blanks at the ends go.
fn checked(value: Field, name: &str, max: usize, required: bool) -> Result<JsStr> {
    let text = value.and_then(Value::as_str).filter(|text| text.len16() <= max).map(JsStr::trim);
    text.filter(|text| !required || !text.is_empty()).map_or_else(|| fail(format!("{name}无效")), Ok)
}

/// `value || ''`, then checked.
fn optional(value: Field, name: &str, max: usize) -> Result<JsStr> {
    value.or_none().map_or(Ok(JsStr::new()), |value| checked(Some(value), name, max, false))
}

/// The digits of a phone number, empty when it is none.
fn phone_key(value: Field) -> String {
    let raw = value.text_or_empty().trim().to_string();
    if regex!(r"^[+\d\s().-]+$").find(&raw).is_none() {
        return String::new();
    }
    let digits: String = raw.chars().filter(char::is_ascii_digit).collect();
    let digits = digits.strip_prefix("00").unwrap_or(&digits);
    if (8..=15).contains(&digits.len()) { digits.into() } else { String::new() }
}

struct Chat {
    account: JsStr,
    id: JsStr,
}

fn chat_of(input: &Value) -> Result<Chat> {
    let account = checked(input.get("account"), "账号标识", 100, true)?;
    let id = checked(input.get("chatId"), "会话标识", 160, true)?;
    let text = id.to_utf8();
    if text.ends_with("@g.us") {
        return fail("第一版不支持群聊同步");
    }
    if regex!(r"^[\w.+:-]+@(c\.us|s\.whatsapp\.net|lid)$").find(&text).is_none() {
        return fail("无法确认单人聊天标识");
    }
    Ok(Chat { account, id })
}

struct Message {
    id: JsStr,
    text: JsStr,
    timestamp: JsStr,
    direction: &'static str,
    kind: &'static str,
}

fn message_of(message: &Value) -> Result<Message> {
    let one_of = |name: &str, allowed: &[&'static str]| {
        let text = message.get(name).and_then(Value::as_str)?;
        allowed.iter().copied().find(|known| *text == **known)
    };
    let Some(direction) = one_of("direction", &DIRECTIONS) else { return fail("消息方向无效") };
    let Some(kind) = one_of("kind", &KINDS) else { return fail("消息类型无效") };
    Ok(Message {
        id: checked(message.get("id"), "消息标识", 400, true)?,
        text: optional(message.get("text"), "消息正文", 20000)?,
        timestamp: optional(message.get("timestamp"), "消息时间", 200)?,
        direction,
        kind,
    })
}

pub struct WhatsApp<'a> {
    db: &'a Db,
    /// The host has its transaction open already.
    in_transaction: bool,
}

impl<'a> WhatsApp<'a> {
    pub fn prepare(db: &Db) -> Result<()> {
        db.exec(SCHEMA)
    }

    /// The database has to be prepared.
    pub fn new(db: &'a Db) -> Self {
        WhatsApp { db, in_transaction: false }
    }

    pub fn in_transaction(db: &'a Db) -> Self {
        WhatsApp { db, in_transaction: true }
    }

    fn write<T>(&self, action: impl FnOnce() -> Result<T>) -> Result<T> {
        if self.in_transaction { action() } else { transaction(self.db, action) }
    }

    fn is_customer(&self, name: Field) -> Result<bool> {
        let Some(name) = name.and_then(Value::as_str) else { return Ok(false) };
        Ok(self.db.get("SELECT name FROM customers WHERE name = ?", &[name.into()])?.is_some())
    }

    fn binding(&self, chat: &Chat) -> Result<Option<Row>> {
        self.db.get(
            "SELECT customer, title, updated_at AS updatedAt FROM whatsapp_conversations WHERE account = ? AND chat_id = ?",
            &[(&chat.account).into(), (&chat.id).into()],
        )
    }

    pub fn status(&self) -> Result<Obj> {
        Ok(obj! { "ok" => true, "protocol" => 1, "messages" => self.db.count("SELECT COUNT(*) AS count FROM whatsapp_messages")? })
    }

    /// Customers with this phone number, or with these letters in their name; and whom the chat belongs to.
    pub fn search(&self, input: &Value) -> Result<Obj> {
        let phone = phone_key(input.get("phone"));
        let query = input.get("query").text_or_empty().trim().to_lower();
        if query.len16() > 100 {
            return fail("搜索词过长");
        }
        let mut found = Vec::new();
        if !phone.is_empty() || query.len16() >= 2 {
            for row in self.db.all("SELECT name, data_json FROM customers", &[])? {
                let Ok(profile) = json::parse(&row.get("data_json").text_or_empty()) else { continue };
                let listed = profile.get("phones").and_then(Value::as_arr).unwrap_or_default();
                let mut phones: Vec<Value> = Vec::new();
                for phone in profile.get("phone").into_iter().chain(listed) {
                    if phone.as_str().is_some() && !phones.contains(phone) {
                        phones.push(phone.clone());
                    }
                }
                let exact = !phone.is_empty() && phones.iter().any(|value| phone_key(Some(value)) == phone);
                let name = row.get("name").text_or_empty();
                let named = || name.to_lower().bytes().windows(query.bytes().len()).any(|part| part == query.bytes());
                if if phone.is_empty() { named() } else { exact } {
                    let country = profile.get("country").text_or_empty();
                    found.push(Value::Obj(obj! { "name" => name, "phones" => phones, "country" => country, "exactPhone" => exact }));
                }
                if found.len() >= MAX_FOUND {
                    break;
                }
            }
        }
        let asked = input.get("account").truthy() && input.get("chatId").truthy();
        let binding = if asked { self.binding(&chat_of(input)?)? } else { None };
        let mut answer = obj! { "ok" => true, "customers" => found };
        match binding {
            Some(binding) if !self.is_customer(binding.get("customer"))? => {
                answer.set("binding", Value::Null);
                answer.set("staleCustomer", Value::from(binding.get("customer")));
            }
            binding => answer.set("binding", binding),
        }
        Ok(answer)
    }

    pub fn bind(&self, input: &Value) -> Result<Obj> {
        let chat = chat_of(input)?;
        let customer = checked(input.get("customer"), "客户", 300, true)?;
        let title = optional(input.get("title"), "聊天标题", 300)?;
        self.write(|| {
            if !self.is_customer(Some(&(&customer).into()))? {
                return fail("客户不存在，请先在订单系统建档");
            }
            if let Some(previous) = self.binding(&chat)? {
                let name = previous.get("customer");
                if name != Some(&(&customer).into()) && self.is_customer(name)? {
                    return fail(text!["此聊天已关联 ", name.text_or_empty(), "，不能覆盖已有聊天归属"]);
                }
            }
            self.db.run(
                "INSERT INTO whatsapp_conversations VALUES(?, ?, ?, ?, ?)
          ON CONFLICT(account, chat_id) DO UPDATE SET title = excluded.title, customer = excluded.customer",
                &[(&chat.account).into(), (&chat.id).into(), (&customer).into(), (&title).into(), (&date::now_iso()).into()],
            )?;
            Ok(obj! { "ok" => true, "customer" => &customer })
        })
    }

    /// Stores what is new; of a message already there it only fills in what was missing.
    pub fn sync(&self, input: &Value) -> Result<Obj> {
        let chat = chat_of(input)?;
        let messages = input.get("messages").and_then(Value::as_arr).filter(|messages| messages.len() <= 100);
        let Some(messages) = messages else { return fail("每批最多同步 100 条消息") };
        let messages = messages.iter().map(message_of).collect::<Result<Vec<_>>>()?;
        let now = date::now_iso();
        self.write(|| {
            let customer = self.binding(&chat)?.and_then(|binding| binding.get("customer").cloned());
            if !self.is_customer(customer.as_ref())? {
                return Err(Error { code: "STALE_BINDING".into(), ..Error::new("请先关联有效客户再同步") });
            }
            let (account, id) = (&chat.account, &chat.id);
            let (mut inserted, mut updated) = (0, 0);
            for Message { id: message, text, timestamp, direction, kind } in &messages {
                let added = self.db.run(
                    "INSERT INTO whatsapp_messages(account, chat_id, message_id, direction, timestamp, text, kind, captured_at)
        VALUES(?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(account, chat_id, message_id) DO NOTHING",
                    &[account.into(), id.into(), message.into(), (*direction).into(), timestamp.into(), text.into(), (*kind).into(), (&now).into()],
                )?;
                inserted += added;
                if added == 0 {
                    updated += self.db.run(
                        "UPDATE whatsapp_messages SET
        text = CASE WHEN text = '' THEN ? ELSE text END,
        timestamp = CASE WHEN timestamp = '' THEN ? ELSE timestamp END,
        kind = CASE WHEN kind = 'other' THEN ? ELSE kind END
        WHERE account = ? AND chat_id = ? AND message_id = ?
        AND ((text = '' AND ? <> '') OR (timestamp = '' AND ? <> '') OR (kind = 'other' AND ? <> 'other'))",
                        &[text.into(), timestamp.into(), (*kind).into(), account.into(), id.into(), message.into(), text.into(), timestamp.into(), (*kind).into()],
                    )?;
                }
            }
            let sql = "UPDATE whatsapp_conversations SET updated_at = ? WHERE account = ? AND chat_id = ?";
            self.db.run(sql, &[(&now).into(), account.into(), id.into()])?;
            Ok(obj! {
                "ok" => true,
                "inserted" => inserted,
                "updated" => updated,
                "duplicate" => messages.len() - inserted - updated,
                "customer" => customer,
                "syncedAt" => &now,
            })
        })
    }

    /// The newest messages of a customer; before: only older ones than this seq.
    pub fn messages(&self, customer: &str, before: &str, limit: usize) -> Result<Obj> {
        let customer = checked(Some(&customer.into()), "客户", 300, true)?;
        let limit = limit.clamp(1, 100);
        let before = Some(number::parse_int(before)).filter(|before| !before.is_nan() && *before != 0.0).unwrap_or(9_007_199_254_740_991.0);
        let total = self.db.get(
            "SELECT COUNT(*) AS n FROM whatsapp_messages m JOIN whatsapp_conversations c
        ON c.account = m.account AND c.chat_id = m.chat_id WHERE c.customer = ?",
            &[(&customer).into()],
        )?;
        let mut rows = self.db.all(
            "SELECT m.seq, m.message_id AS id, m.account, m.chat_id AS chatId,
        m.direction, m.timestamp, m.text, m.kind, m.captured_at AS capturedAt
        FROM whatsapp_messages m JOIN whatsapp_conversations c ON c.account = m.account AND c.chat_id = m.chat_id
        WHERE c.customer = ? AND m.seq < ? ORDER BY m.seq DESC LIMIT ?",
            &[(&customer).into(), before.into(), (limit + 1).into()],
        )?;
        let more = rows.len() > limit;
        rows.truncate(limit);
        let next = rows.last().filter(|_| more).and_then(|row| row.get("seq")).cloned();
        let rows: Vec<Value> = rows.into_iter().map(Value::Obj).collect();
        Ok(obj! { "ok" => true, "total" => total.and_then(|total| total.get("n").cloned()), "messages" => rows, "nextBefore" => next })
    }
}

/// Gives the chats of one customer to another. chats: only these (`[{ account, chatId }]`). Returns the ones that moved, so a
/// later undo can move exactly those back.
pub fn move_chats(db: &Db, from: &JsStr, to: &JsStr, chats: Option<&[Value]>) -> Result<Vec<Value>> {
    // The first WhatsApp request makes the table.
    if !db.has_table("whatsapp_conversations")? {
        return Ok(Vec::new());
    }
    let mut rows = db.all("SELECT account, chat_id AS chatId FROM whatsapp_conversations WHERE customer = ?", &[from.into()])?;
    rows.retain(|row| chats.is_none_or(|chats| chats.iter().any(|chat| ["account", "chatId"].iter().all(|name| chat.get(name) == row.get(name)))));
    for row in &rows {
        let sql = "UPDATE whatsapp_conversations SET customer = ? WHERE customer = ? AND account = ? AND chat_id = ?";
        db.run(sql, &[to.into(), from.into(), (&row.get("account").text_or_empty()).into(), (&row.get("chatId").text_or_empty()).into()])?;
    }
    Ok(rows.into_iter().map(Value::Obj).collect())
}

/// Several renames that happened together, from and to. They are applied as one step, through names no customer can have, so
/// two customers that took each other's name end up with their own chats.
pub fn rename_customers(db: &Db, renames: &[(JsStr, JsStr)]) -> Result<()> {
    let parked = |index: usize| JsStr::from(format!("\0renaming-{index}"));
    for (index, (from, _)) in renames.iter().enumerate() {
        move_chats(db, from, &parked(index), None)?;
    }
    for (index, (_, to)) in renames.iter().enumerate() {
        move_chats(db, &parked(index), to, None)?;
    }
    Ok(())
}
