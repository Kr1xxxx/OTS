//! Which lark-cli profile sends to which Feishu group (feishu-settings.js). Deployment configuration belongs outside the app
//! bundle and outside source control. The profile name and the chat id never leave this Mac: the settings page only learns
//! whether they are set.
use crate::error::{Result, http_error};
use crate::file_store::atomic_write;
use crate::js::{JsStr, Obj, Value, json, number};
use crate::{node, obj, regex};
use std::io::Read;
use std::os::unix::fs::OpenOptionsExt;

const MAX_BYTES: u64 = 16384;
const PLACEHOLDER_PROFILE: &str = "OTS_BOT_CONFIGURE";

#[derive(Clone, Default)]
pub struct FeishuSettings {
    pub profile: String,
    pub chat_name: JsStr,
    pub chat_id: String,
    pub cli_path: String,
    pub configured: bool,
    /// `missing`, `invalid` or `configured`
    pub state: &'static str,
    /// Why not configured, for the page.
    pub reason: String,
}

fn unavailable(state: &'static str, reason: impl Into<String>) -> FeishuSettings {
    FeishuSettings { chat_name: "订单通知群（待配置）".into(), state, reason: reason.into(), ..FeishuSettings::default() }
}

fn has_controls(text: &JsStr) -> bool {
    text.units().any(|unit| unit < 0x20 || unit == 0x7f)
}

fn trimmed(raw: &Obj, name: &str) -> JsStr {
    raw.get(name).and_then(Value::as_str).map(JsStr::trim).unwrap_or_default()
}

/// One rule set for reading the file and for saving from the settings page.
fn validate(raw: &Value) -> std::result::Result<FeishuSettings, &'static str> {
    let Value::Obj(raw) = raw else { return Err("配置文件内容不是一个 JSON 对象") };
    let [profile, chat_id, chat_name, cli_path] = ["profile", "chatId", "chatName", "cliPath"].map(|name| trimmed(raw, name));
    if profile.is_empty() {
        return Err("缺少 profile（lark-cli 里机器人配置的名字）");
    }
    if chat_id.is_empty() {
        return Err("缺少群 ID（chatId）");
    }
    let chat_name = if chat_name.is_empty() { "订单通知群".into() } else { chat_name };
    if profile == *PLACEHOLDER_PROFILE {
        return Err("profile 还是示例占位值，请改成 lark-cli 里真实的 profile 名");
    }
    let named = |text: &&str| regex!(r"^[\p{L}\p{N}_][\p{L}\p{N} ._-]{0,127}$", "u").find(text).is_some();
    let Some(profile) = profile.as_str().filter(named) else {
        return Err("profile 只能用字母、数字、空格、点、下划线和短横线，最长 128 个字符，不能以符号开头");
    };
    let is_chat = |text: &&str| {
        let rest = text.strip_prefix("oc_").unwrap_or_default();
        !rest.is_empty() && rest.bytes().all(|b| b.is_ascii_alphanumeric()) && text.len() <= 128
    };
    let Some(chat_id) = chat_id.as_str().filter(is_chat) else {
        return Err("群 ID 格式不对：应以 oc_ 开头，后面只有字母和数字");
    };
    if chat_id.contains("CONFIGURE") {
        return Err("群 ID 还是示例占位值，请改成真实的群 ID");
    }
    if chat_name.len16() > 200 || has_controls(&chat_name) {
        return Err("群名称太长或含有控制字符");
    }
    let whole_path = cli_path.bytes().first() == Some(&b'/') && cli_path.len16() <= 1024 && !has_controls(&cli_path);
    if !cli_path.is_empty() && !whole_path {
        return Err("lark-cli 路径要写完整路径（以 / 开头）");
    }
    Ok(FeishuSettings {
        profile: profile.into(),
        chat_name,
        chat_id: chat_id.into(),
        cli_path: cli_path.to_string(),
        configured: true,
        state: "configured",
        reason: String::new(),
    })
}

/// Missing or invalid configuration disables only notifications, never the order database.
pub fn read(file: &str) -> FeishuSettings {
    let invalid = |reason: &str| unavailable("invalid", reason);
    let opened = std::fs::OpenOptions::new().read(true).custom_flags(libc::O_NONBLOCK | libc::O_NOFOLLOW).open(file);
    let opened = match opened {
        Ok(opened) => opened,
        Err(error) => {
            return match error.raw_os_error() {
                Some(libc::ENOENT) => unavailable("missing", "还没有配置飞书"),
                Some(libc::ELOOP) => invalid("配置文件是符号链接，出于安全不会读取"),
                _ => invalid("配置文件无法读取（权限不足）"),
            };
        }
    };
    let Ok(meta) = opened.metadata() else { return invalid("配置文件无法读取") };
    if !meta.is_file() {
        return invalid("配置文件不是普通文件");
    }
    let mut bytes = Vec::new();
    if opened.take(MAX_BYTES + 1).read_to_end(&mut bytes).is_err() {
        return invalid("配置文件无法读取");
    }
    if meta.len() > MAX_BYTES || bytes.len() as u64 > MAX_BYTES {
        return invalid("配置文件太大（超过 16 KB）");
    }
    // A UTF-8 file saved by TextEdit or Notepad may begin with a byte order mark.
    let text = JsStr::from_utf8_lossy(bytes.strip_prefix("\u{feff}".as_bytes()).unwrap_or(&bytes));
    let raw = match json::parse(&text) {
        Ok(raw) => raw,
        Err(_) if text.to_utf8().contains(['\u{201c}', '\u{201d}', '\u{2018}', '\u{2019}']) => {
            return invalid("配置文件里有中文弯引号（\u{201c} \u{201d}），请改成英文直引号 \"");
        }
        Err(error) => {
            let message = error.0.to_string();
            let place = regex!(r"position (\d+)").find(&message).and_then(|found| found.group(1)).map(|digits| number::string_to_number(&message[digits]));
            let near = place.map(|at| format!("（第 {} 个字符附近）", number::number_to_string(at + 1.0))).unwrap_or_default();
            return invalid(&format!("配置文件不是有效的 JSON{near}"));
        }
    };
    validate(&raw).unwrap_or_else(invalid)
}

/// Saving from the settings page: a blank profile or chat id keeps what is saved (they are never sent to the page), so does a
/// cliPath that is not a text. The file is replaced; a symbolic link in its place too, it is never followed.
pub fn write(file: &str, input: &Obj) -> Result<()> {
    let current = read(file);
    let given = |name: &str, kept: Value| Some(trimmed(input, name)).filter(|text| !text.is_empty()).map_or(kept, Value::from);
    let next = obj! {
        "profile" => given("profile", (&current.profile).into()),
        "chatName" => given("chatName", if current.configured { (&current.chat_name).into() } else { "".into() }),
        "chatId" => given("chatId", (&current.chat_id).into()),
        "cliPath" => match input.get("cliPath") {
            Some(Value::Str(path)) => path.trim(),
            _ => (&current.cli_path).into(),
        },
    };
    let checked = validate(&next.into()).map_err(|reason| http_error(400, reason))?;
    let mut saved = obj! { "profile" => &checked.profile, "chatName" => &checked.chat_name, "chatId" => &checked.chat_id };
    if !checked.cli_path.is_empty() {
        saved.set("cliPath", &checked.cli_path);
    }
    node::mkdir_all(node::dirname(file))?;
    atomic_write(file, format!("{}\n", json::stringify_pretty(&saved.into())).as_bytes())
}
