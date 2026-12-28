//! Messages to the Feishu group: an order, the daily brief, a test (feishu-notify.js). The record of what went out lies in
//! `notification_deliveries`, one row per order.
use crate::attachments::Attachments;
use crate::db::{Bound, Row};
use crate::error::{Error, Result, http_error};
use crate::feishu_settings::{self, FeishuSettings};
use crate::js::{JsStr, Maybe, Obj, Value, date, json, number};
use crate::lark_cli::{self, Failure};
use crate::storage::{SharedStorage, Storage};
use crate::store_fields::Field;
use crate::{node, obj, regex};
use sha2::{Digest, Sha256};
use std::process::Stdio;
use std::time::{Duration, Instant};

const IMAGE_LIMIT_BYTES: u64 = 10 * 1024 * 1024;
/// A message still being sent after this long will not get there any more, or did and nobody heard of it.
const STALE_MS: i64 = 2 * 60 * 1000;
const NO_ANSWER: &str = "上次发送没有完成，消息可能已经发到群里：请先看一眼群，再决定是否重新发送";

// ---- the text ----

fn local_date_time() -> String {
    let at = date::local_fields(date::now_ms());
    format!("{}-{:02}-{:02} {:02}:{:02}:{:02}", at.year, at.month, at.day, at.hour, at.minute, at.second)
}

/// `String(value ?? '').trim()`
fn text(value: Field) -> JsStr {
    value.filter(|value| **value != Value::Null).map(|value| value.to_js_string().trim()).unwrap_or_default()
}

fn replace_start(line: String, pattern: &regress::Regex, replacement: impl FnOnce(&str) -> String) -> String {
    match pattern.find(&line).map(|found| found.range()) {
        Some(found) => format!("{}{}", replacement(&line[found.clone()]), &line[found.end..]),
        None => line,
    }
}

/// Words of customers and orders are plain text in the group. Marks of Markdown are escaped, control characters and those that
/// turn the direction of writing (U+202E) are dropped. From the second line on a value (an address, a note) is indented by two
/// wide spaces, and what would begin a heading, a list or a rule there becomes the wide form of itself: no text of a customer
/// looks like a field of the message.
pub fn escape_markdown(value: Field) -> String {
    let value = value.filter(|value| **value != Value::Null).map(Value::to_js_string).unwrap_or_default();
    let value = value.to_utf8().replace("\r\n", "\n").replace('\r', "\n");
    let mut escaped = String::new();
    for c in value.chars() {
        match c {
            '\0'..='\u{8}' | '\u{b}' | '\u{c}' | '\u{e}'..='\u{1f}' | '\u{7f}' => {}
            '\u{200e}' | '\u{200f}' | '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}' => {}
            '\\' | '`' | '*' | '_' | '[' | ']' => escaped.extend(['\\', c]),
            '<' => escaped.push('＜'),
            '>' => escaped.push('＞'),
            '~' => escaped.push('～'),
            '|' => escaped.push('｜'),
            c => escaped.push(c),
        }
    }
    let lines: Vec<&str> = escaped.split('\n').map(crate::js::js_trim).collect();
    let (Some(first), Some(last)) = (lines.iter().position(|line| !line.is_empty()), lines.iter().rposition(|line| !line.is_empty())) else { return "未填写".into() };
    let plain = |line: &str| {
        let line = replace_start(line.into(), regex!(r"^#{1,6}(?=\s|$)"), |marks| "＃".repeat(marks.len()));
        let line = replace_start(line, regex!(r"^(?:[-=]\s*){2,}$"), |rule| rule.replace('-', "－").replace('=', "＝"));
        let line = replace_start(line, regex!(r"^[-+](?=\s)"), |mark| if mark == "-" { "－" } else { "＋" }.into());
        replace_start(line, regex!(r"^(\d{1,9})([.)])(?=\s|$)"), |item| item.replace('.', "．").replace(')', "）"))
    };
    let lines = lines[first..=last].iter().enumerate().map(|(index, line)| match index {
        0 => line.to_string(),
        _ if line.is_empty() => String::new(),
        _ => format!("\u{3000}\u{3000}{}", plain(line)),
    });
    lines.collect::<Vec<_>>().join("\n")
}

/// `USD 1,234.50`
pub fn amount(order: &Obj) -> String {
    let currency = order.get("currency").or_none().map_or_else(|| "USD".into(), |currency| currency.to_js_string().trim().to_upper());
    let amount = order.get("amount").or_none().map_or(0.0, Value::to_number);
    let amount = if amount.is_finite() { number::with_cents(amount) } else { "0.00".into() };
    format!("{} {amount}", if currency.is_empty() { "USD".into() } else { currency })
}

/// One thing per line. Old data, or data from elsewhere, has a list instead.
fn detail(order: &Obj) -> Option<Value> {
    let detail = order.get("orderDetail");
    let lines = detail.and_then(Value::as_arr).map(|lines| lines.iter().map(|line| if *line == Value::Null { String::new() } else { line.to_js_string().to_string() }).collect::<Vec<_>>().join("\n"));
    lines.map(Value::from).or_else(|| detail.cloned())
}

/// Something about the pictures of an order, by their number in it.
type Numbered<T> = Vec<(usize, T)>;

struct Context {
    order: Obj,
    customer: Obj,
}

impl Context {
    /// What the message says, kept with the delivery: when one of these changes, the page says that the group has old words.
    fn fields(&self) -> Obj {
        let (order, customer) = (&self.order, &self.customer);
        obj! {
            "client" => text(order.get("client")),
            "num" => text(order.get("num")),
            "email" => text(customer.get("email")),
            "phone" => text(customer.get("phone")),
            "address" => text(customer.get("address")),
            "amount" => amount(order),
            "paymentChannel" => text(order.get("paymentChannel")),
            "orderDetail" => text(detail(order).as_ref()),
            "note" => text(order.get("note")),
        }
    }

    fn markdown(&self, images: &[(usize, String)], skipped: &[(usize, &str)]) -> String {
        let (order, customer) = (&self.order, &self.customer);
        let line = |name: &str, value: Field| format!("**{name}：** {}", escape_markdown(value));
        let mut lines = vec![
            line("客户名称", order.get("client")),
            line("订单号", order.get("num")),
            line("邮箱", customer.get("email")),
            line("手机号", customer.get("phone")),
            line("收货地址", customer.get("address")),
            String::new(),
            line("订单金额", Some(&amount(order).into())),
            line("收款方式", order.get("paymentChannel")),
            line("订单详情", detail(order).as_ref()),
            line("订单备注", order.get("note")),
        ];
        for (index, key) in images {
            lines.extend([String::new(), format!("![附件 {index}]({key})")]);
        }
        if !skipped.is_empty() {
            let skipped: Vec<String> = skipped.iter().map(|(index, reason)| format!("附件 {index}（{reason}）")).collect();
            lines.extend([String::new(), format!("**未能附上的图片：** {}", skipped.join("、"))]);
        }
        lines.join("\n")
    }
}

/// One section of the daily brief: a bold line with sign, name and total, and below it the names of orders and tasks.
fn brief_sections(brief: &Obj) -> Vec<String> {
    let rows = brief.get("rows").and_then(Value::as_arr).unwrap_or_default();
    let section = |row: &Value| {
        let mut title = JsStr::new();
        for part in [row.get("title"), row.get("amount")].iter().filter_map(Maybe::or_none) {
            title.push_str(if title.is_empty() { "" } else { " · " });
            title.push(&part.to_js_string());
        }
        let head = format!("{} **{}**", row.get("icon").text_or_empty(), escape_markdown(Some(&title.into())));
        let lines = row.get("lines").and_then(Value::as_arr).unwrap_or_default().iter().map(|line| escape_markdown(Some(line)));
        std::iter::once(head).chain(lines).collect::<Vec<_>>().join("\n")
    };
    rows.iter().map(section).collect()
}

fn brief_card(brief: &Obj) -> Obj {
    let mut elements: Vec<Value> = Vec::new();
    for content in brief_sections(brief) {
        if !elements.is_empty() {
            elements.push(obj! { "tag" => "hr" }.into());
        }
        elements.push(obj! { "tag" => "div", "text" => obj! { "tag" => "lark_md", "content" => content } }.into());
    }
    obj! {
        "config" => obj! { "wide_screen_mode" => true },
        "header" => obj! { "template" => "purple", "title" => obj! { "tag" => "plain_text", "content" => brief.get("title").cloned() } },
        "elements" => elements,
    }
}

// ---- pictures ----

/// Feishu takes no AVIF or HEIC and nothing over 10 MB: macOS makes a JPEG of those.
fn convert(source: &str, folder: &str, index: usize) -> Option<String> {
    const SIPS: &str = "/usr/bin/sips";
    if folder.is_empty() || !node::exists(SIPS) {
        return None;
    }
    let output = node::join(folder, &format!("attachment-{index}.jpg"));
    let mut command = node::command(SIPS);
    command.args(["-s", "format", "jpeg", "-s", "formatOptions", "80", "-Z", "3000", source, "--out", &output]);
    command.env_clear().env("PATH", "/usr/bin:/bin").env("HOME", node::home_dir()).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null());
    let mut child = command.spawn().ok()?;
    let ended = node::wait_until(&mut child, Instant::now() + Duration::from_secs(30));
    if ended.is_none() {
        let _ = child.kill();
        let _ = child.wait();
    }
    let size = std::fs::metadata(&output).map_or(0, |meta| meta.len());
    (ended.is_some_and(|status| status.success()) && (1..=IMAGE_LIMIT_BYTES).contains(&size)).then_some(output)
}

/// A folder of its own for the converted pictures, gone when the message is out.
struct WorkFolder(String);

impl WorkFolder {
    fn new() -> WorkFolder {
        let folder = std::env::temp_dir().join(format!("ots-feishu-{}", node::hex(&node::random_bytes::<6>())));
        let folder = folder.to_string_lossy().into_owned();
        let made = std::fs::create_dir(&folder).is_ok() && node::chmod(&folder, 0o700).is_ok();
        WorkFolder(if made { folder } else { String::new() })
    }
}

impl Drop for WorkFolder {
    fn drop(&mut self) {
        if !self.0.is_empty() {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }
}

// ---- deliveries ----

/// How the sending of an order went, for the page.
pub fn delivery_fields(row: &Row, chat_name: &JsStr) -> Obj {
    let status = row.get("status").text_or_empty();
    let since = row.get("started_at").or_none().or(row.get("updated_at").or_none()).and_then(|at| date::parse(&at.to_js_string().to_utf8()));
    let stale = status == *"sending" && since.is_none_or(|since| date::now_ms() - since >= STALE_MS);
    let kind = if stale { "timeout".into() } else { row.get("error_kind").text_or_empty() };
    let or_empty = |name: &str| row.get(name).or_none().cloned().unwrap_or_else(|| "".into());
    let retryable = (stale || status == *"failed") && lark_cli::is_retryable(if kind.is_empty() { "generic" } else { kind.as_str().unwrap_or_default() });
    let mut fields = obj! {
        "status" => if stale { "failed".into() } else { status },
        "chatName" => chat_name,
        "sentAt" => or_empty("sent_at"),
        "messageId" => or_empty("message_id"),
        "error" => if stale { NO_ANSWER.into() } else { or_empty("last_error") },
        "errorKind" => &kind,
        "retryable" => retryable,
        "updatedAt" => or_empty("updated_at"),
    };
    let sent = row.get("sent_fields").and_then(Value::as_str).and_then(|sent| json::parse(sent).ok());
    if let Some(sent) = sent.filter(|sent| matches!(sent, Value::Obj(_) | Value::Arr(_))) {
        fields.set("sentFields", sent);
    }
    fields
}

fn delivery_answer(row: &Row, chat_name: &JsStr) -> Obj {
    let fields = delivery_fields(row, chat_name);
    let mut answer = obj! { "ok" => fields.get("status") == Some(&"sent".into()) };
    fields.iter().for_each(|(name, value)| answer.set(name, value));
    answer
}

fn delivery(storage: &Storage, order_id: &JsStr) -> Result<Option<Row>> {
    // The page shows this text when there is no database; it is the one Node gives.
    let database = storage.database().map_err(|_| Error::new("Cannot read properties of null (reading 'prepare')"))?;
    database.get("SELECT * FROM notification_deliveries WHERE order_id = ?", &[order_id.into()])
}

fn order_id(value: Field) -> Result<JsStr> {
    let id = value.text_or_empty().trim();
    if id.is_empty() { Err(http_error(400, "orderId is required")) } else { Ok(id) }
}

/// A failure of lark-cli or of anything else on the way.
enum Trouble {
    Lark(Failure),
    Other(Error),
}

impl From<Failure> for Trouble {
    fn from(failure: Failure) -> Trouble {
        Trouble::Lark(failure)
    }
}

impl From<Error> for Trouble {
    fn from(error: Error) -> Trouble {
        Trouble::Other(error)
    }
}

pub struct FeishuNotifier {
    storage: SharedStorage,
    attachments: Attachments,
    /// Where lark-cli runs when it needs no file.
    folder: String,
}

impl FeishuNotifier {
    pub fn new(storage: SharedStorage, attachments: Attachments, folder: String) -> FeishuNotifier {
        FeishuNotifier { storage, attachments, folder }
    }

    pub fn settings(&self) -> FeishuSettings {
        feishu_settings::read(&self.storage.lock().paths.feishu_settings)
    }

    fn message(&self, settings: &FeishuSettings, content: &[&str], key: &str) -> std::result::Result<Obj, Failure> {
        let mut args = vec!["im", "+messages-send", "--chat-id", &settings.chat_id];
        args.extend(content);
        args.extend(["--idempotency-key", key]);
        lark_cli::run(settings, &args, &self.folder)
    }

    fn context(storage: &Storage, id: &JsStr) -> Result<Context> {
        let database = storage.database()?;
        let row = database.get("SELECT bucket, data_json FROM orders WHERE id = ?", &[id.into()])?;
        let row = row.filter(|row| row.get("bucket") == Some(&"orders".into())).ok_or_else(|| http_error(404, "订单不存在"))?;
        let read = |row: &Row| -> Result<Obj> { Ok(json::parse(&row.get("data_json").text_or_empty())?.as_obj().cloned().unwrap_or_default()) };
        let order = read(&row)?;
        if order.get("isDraft").truthy() {
            return Err(http_error(409, "草稿订单不能发送群通知"));
        }
        let client = order.get("client").text_or_empty();
        let customer = database.get("SELECT data_json FROM customers WHERE name = ?", &[(&client).into()])?;
        Ok(Context { customer: customer.as_ref().map_or_else(|| Ok(Obj::new()), read)?, order })
    }

    pub fn order_status(&self, id: &str) -> Result<Obj> {
        let id = order_id(Some(&id.into()))?;
        let storage = self.storage.lock();
        let chat_name = feishu_settings::read(&storage.paths.feishu_settings).chat_name;
        Ok(delivery(&storage, &id)?.map_or_else(|| obj! { "ok" => false, "status" => "skipped" }, |row| delivery_answer(&row, &chat_name)))
    }

    /// Sends an order to the group, once: sent already, it only says so.
    pub fn send_order(&self, id: Field) -> Result<Obj> {
        let id = order_id(id)?;
        let (context, settings, id, key) = {
            let storage = self.storage.lock();
            let context = Self::context(&storage, &id)?;
            let id = context.order.get("id").map(Value::to_js_string).unwrap_or(id);
            let settings = feishu_settings::read(&storage.paths.feishu_settings);
            let existing = delivery(&storage, &id)?;
            let known = |name: &str| existing.as_ref().and_then(|row| row.get(name)).text_or_empty();
            if known("status") == *"sent" {
                let mut answer = delivery_answer(existing.as_ref().unwrap_or(&Row::new()), &settings.chat_name);
                answer.set("alreadySent", true);
                return Ok(answer);
            }
            if known("status") == *"sending" && date::parse(&known("started_at").to_utf8()).is_some_and(|since| date::now_ms() - since < STALE_MS) {
                return Err(http_error(409, "群消息正在发送，请稍候").details(obj! { "status" => "sending", "chatName" => &settings.chat_name }));
            }
            if !settings.configured {
                return Err(Self::refused(&Failure::config(&settings), &settings));
            }
            let key = Some(known("idempotency_key").to_string()).filter(|key| !key.is_empty()).unwrap_or_else(|| format!("trade-order-{}", &node::hex(&Sha256::digest(id.to_utf8().as_bytes()))[..32]));
            let started_at = date::now_iso();
            let sql = "INSERT INTO notification_deliveries(
                    order_id, channel, status, idempotency_key, started_at, sent_at, message_id, last_error, updated_at
                ) VALUES(?, 'feishu_group', 'sending', ?, ?, '', '', '', ?)
                ON CONFLICT(order_id) DO UPDATE SET
                    status = 'sending', idempotency_key = excluded.idempotency_key,
                    started_at = excluded.started_at, last_error = '', error_kind = '', updated_at = excluded.updated_at";
            storage.database()?.run(sql, &[(&id).into(), (&key).into(), (&started_at).into(), (&started_at).into()])?;
            (context, settings, id, key)
        };
        self.deliver(&context, &settings, &id, &key).or_else(|trouble| {
            let failure = match trouble {
                Trouble::Lark(failure) => failure,
                Trouble::Other(error) => {
                    crate::log!("Order notification: {}", error.message);
                    Failure::new("generic")
                }
            };
            let sql = "UPDATE notification_deliveries SET status = 'failed', last_error = ?, error_kind = ?, updated_at = ? WHERE order_id = ?";
            self.storage.lock().database()?.run(sql, &[(&failure.message).into(), failure.kind.into(), (&date::now_iso()).into(), (&id).into()])?;
            Err(Self::refused(&failure, &settings))
        })
    }

    fn refused(failure: &Failure, settings: &FeishuSettings) -> Error {
        http_error(503, &failure.message).details(obj! {
            "status" => "failed",
            "error" => &failure.message,
            "errorKind" => failure.kind,
            "retryable" => lark_cli::is_retryable(failure.kind),
            "chatName" => &settings.chat_name,
        })
    }

    fn deliver(&self, context: &Context, settings: &FeishuSettings, id: &JsStr, key: &str) -> std::result::Result<Obj, Trouble> {
        let folder = WorkFolder::new();
        let (files, mut skipped) = self.images(&context.order, &folder.0);
        let mut images = Vec::new();
        for (index, file) in files {
            match Self::upload(&file, settings) {
                Ok(image) => images.push((index, image)),
                // Feishu does not take this one picture: the words go without it. When nothing at all would go through
                // (rights, login, network, too slow), it fails.
                Err(failure) if failure.kind == "generic" => skipped.push((index, "飞书拒收")),
                Err(failure) => return Err(failure.into()),
            }
        }
        skipped.sort_by_key(|(index, _)| *index);
        let sent = self.message(settings, &["--markdown", &context.markdown(&images, &skipped)], key)?;
        let sent_at = sent.get("create_time").or_none().cloned().unwrap_or_else(|| local_date_time().into());
        let sent_text = sent_at.to_js_string();
        let sent_at = sent_at.as_num().map_or_else(|| Bound::from(&sent_text), Bound::from);
        let message_id = sent.get("message_id").text_or_empty();
        let fields = json::stringify_obj(&context.fields());
        let storage = self.storage.lock();
        let sql = "UPDATE notification_deliveries
            SET status = 'sent', sent_at = ?, message_id = ?, last_error = '', error_kind = '', sent_fields = ?, updated_at = ?
            WHERE order_id = ?";
        storage.database()?.run(sql, &[sent_at, (&message_id).into(), (&fields).into(), (&date::now_iso()).into(), id.into()])?;
        let mut answer = delivery_answer(&delivery(&storage, id)?.unwrap_or_default(), &settings.chat_name);
        if !skipped.is_empty() {
            answer.set("skippedImages", skipped.len());
        }
        Ok(answer)
    }

    /// The pictures of an order that Feishu can take, and those it cannot with the reason. They are numbered as in the order.
    fn images(&self, order: &Obj, folder: &str) -> (Numbered<String>, Numbered<&'static str>) {
        let (mut files, mut skipped) = (Vec::new(), Vec::new());
        let is_picture = |item: &&Value| {
            let same = item.get("fileUrl") == item.get("thumbUrl");
            item.get("fileUrl").truthy() && (!same || regex!("图片|image", "i").find(&item.get("type").text_or_empty().to_utf8()).is_some())
        };
        let items = order.get("attachments").and_then(Value::as_arr).unwrap_or_default();
        for (index, item) in items.iter().filter(is_picture).enumerate().map(|(index, item)| (index + 1, item)) {
            let target = self.attachments.target(&item.get("fileUrl").text_or_empty()).unwrap_or_default();
            let size = std::fs::metadata(&target).ok().filter(std::fs::Metadata::is_file).map_or(0, |meta| meta.len());
            if size == 0 {
                skipped.push((index, "文件不存在"));
                continue;
            }
            let supported = regex!(r"\.(png|jpe?g|webp|gif|bmp)$", "i").find(&target).is_some();
            if supported && size <= IMAGE_LIMIT_BYTES {
                files.push((index, target));
            } else if let Some(converted) = convert(&target, folder, index) {
                files.push((index, converted));
            } else {
                skipped.push((index, if supported { "超过 10 MB" } else { "格式不支持" }));
            }
        }
        (files, skipped)
    }

    fn upload(file: &str, settings: &FeishuSettings) -> std::result::Result<String, Failure> {
        let name = format!("./{}", node::basename(file));
        let args = ["im", "images", "create", "--data", r#"{"image_type":"message"}"#, "--file", &name];
        let key = lark_cli::run(settings, &args, node::dirname(file))?.get("image_key").text_or_empty().to_string();
        if key.starts_with("img_") { Ok(key) } else { Err(Failure::new("generic")) }
    }

    /// The test button of the settings page. Its answer is a good one in any case.
    pub fn send_test(&self) -> Obj {
        let settings = self.settings();
        let text = format!("**OTS 测试消息：** 飞书通知已连通（{}）", local_date_time());
        let key = format!("trade-order-test-{}", node::hex(&node::random_bytes::<12>()));
        match self.message(&settings, &["--markdown", &text], &key) {
            Ok(sent) => {
                let sent_at = sent.get("create_time").or_none().cloned().unwrap_or_else(|| local_date_time().into());
                obj! { "ok" => true, "chatName" => settings.chat_name, "sentAt" => sent_at }
            }
            Err(failure) => obj! { "ok" => false, "message" => failure.message, "errorKind" => failure.kind },
        }
    }

    /// The daily brief (daily_brief.rs decides when): a card, and one key per day, so that a second try is not a second message.
    /// When Feishu or an old lark-cli takes no card, it goes as text like an order.
    pub fn send_brief(&self, brief: &Obj) -> std::result::Result<(), Failure> {
        let settings = self.settings();
        let key = format!("trade-order-brief-{}", brief.get("date").text_or_empty());
        let card = json::stringify_obj(&brief_card(brief));
        match self.message(&settings, &["--msg-type", "interactive", "--content", &card], &key) {
            Err(failure) if failure.kind == "generic" => {
                let title = format!("**{}**", escape_markdown(brief.get("title")));
                let text = std::iter::once(title).chain(brief_sections(brief)).collect::<Vec<_>>().join("\n\n");
                self.message(&settings, &["--markdown", &text], &key).map(drop)
            }
            sent => sent.map(drop),
        }
    }
}

/// What the settings page may know about Feishu.
pub fn status(storage: &Storage) -> Obj {
    let settings = feishu_settings::read(&storage.paths.feishu_settings);
    let cli = lark_cli::find(&settings);
    let last = |column: &str, status: &str| {
        let sql = format!("SELECT {column} FROM notification_deliveries WHERE status = '{status}' ORDER BY updated_at DESC LIMIT 1");
        let row = storage.database.as_ref().and_then(|db| db.get(&sql, &[]).ok().flatten());
        row.and_then(|row| row.get(column).or_none().cloned()).unwrap_or_else(|| "".into())
    };
    obj! {
        "ok" => true,
        "configured" => settings.configured,
        "state" => settings.state,
        "reason" => &settings.reason,
        "chatName" => if settings.configured { settings.chat_name.clone() } else { JsStr::new() },
        "profileSaved" => !settings.profile.is_empty(),
        "chatIdSaved" => !settings.chat_id.is_empty(),
        "cliPath" => &settings.cli_path,
        "cli" => obj! {
            "found" => cli.is_some(),
            "kind" => cli.as_ref().map_or("", |cli| if cli.is_script { "node" } else { "native" }),
        },
        "lastSentAt" => last("sent_at", "sent"),
        "lastError" => last("last_error", "failed"),
    }
}
