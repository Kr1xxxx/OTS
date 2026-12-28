//! The AI, carrier and PI settings (app-settings.js): plain JSON files in the data folder, with the keys kept apart in
//! secrets/ (files readable by the user only). Values are checked when they arrive from the page and again when a file is
//! read, so a hand-edited or old file cannot put anything else in.
use crate::error::{Error, Result, http_error};
use crate::file_store::{atomic_write, read_json};
use crate::js::{JsStr, Maybe, Obj, Value, json, number};
use crate::storage::Paths;
use crate::store_fields::Field;
use crate::subscriptions::is_data_picture;
use crate::{node, obj, text};
use url::Url;

pub type Limits = [(&'static str, usize)];

pub const AI_LIMITS: &Limits =
    &[("enabled", 10), ("provider", 20), ("baseUrl", 500), ("model", 200), ("apiKey", 1000), ("lastTestAt", 64), ("lastTestStatus", 500)];
pub const TRACKING_LIMITS: &Limits = &[
    ("dhlApiEnabled", 10),
    ("dhlApiKey", 1000),
    ("fedexApiEnabled", 10),
    ("fedexApiKey", 1000),
    ("fedexApiSecret", 1000),
    ("fedexEnv", 10),
    ("autoDhlUpdate", 10),
    ("autoRunTimes", 100),
    ("lastCheckedAt", 64),
    ("lastStatus", 500),
    ("lastDhlCheckedAt", 64),
    ("lastDhlStatus", 500),
    ("lastFedexCheckedAt", 64),
    ("lastFedexStatus", 500),
    ("lastAutoRunAt", 64),
    ("lastAutoRunSlot", 64),
    ("lastAutoOkCount", 12),
    ("lastAutoFailCount", 12),
];
pub const PI_LIMITS: &Limits = &[
    ("companyName", 200),
    ("address", 500),
    ("phone", 100),
    ("email", 200),
    ("validDays", 3),
    ("paymentInfo", 1200),
    ("terms", 1200),
    ("logo", MAX_LOGO),
];
const MAX_LOGO: usize = 600_000;

const TRACKING_SECRETS: [&str; 3] = ["dhlApiKey", "fedexApiKey", "fedexApiSecret"];
const NOT_ASKED: &str = "尚未查询";
const NOT_TESTED: &str = "尚未测试连接";
const DEFAULT_BASE_URL: &str = "https://openrouter.ai/api/v1";
const DEFAULT_MODEL: &str = "deepseek/deepseek-v4.1-flash";

/// A text field of the settings: a text or a number counts, anything else (an object, a list) is as good as not filled in;
/// what is too long is cut. Old files and new values both go through here.
fn setting_text(value: Field, max: usize, fallback: &str) -> JsStr {
    let text = match value {
        Some(value @ (Value::Str(_) | Value::Num(_))) => value.to_js_string().trim(),
        _ => JsStr::new(),
    };
    if text.is_empty() { fallback.into() } else { text.head(max) }
}

fn limit(limits: &Limits, name: &str) -> usize {
    limits.iter().find(|(known, _)| *known == name).map_or(0, |(_, max)| *max)
}

/// The wrong kind or too long gets 400 with the name of the field. Unknown fields are nobody's business: they are dropped
/// when the settings are written.
pub fn check_fields(body: &Obj, limits: &Limits) -> Result<()> {
    for (name, max) in limits {
        match body.get(name) {
            None | Some(Value::Null) => {}
            Some(value @ (Value::Str(_) | Value::Num(_))) => {
                if value.to_js_string().len16() > *max {
                    return Err(http_error(400, format!("{name} 太长了（最多 {max} 个字符）")));
                }
            }
            _ => return Err(http_error(400, format!("{name} 必须是文字"))),
        }
    }
    Ok(())
}

/// When to look for new tracking by itself: `HH:MM` with commas between, such as 09:00,18:00; empty means the default.
pub fn check_run_times(value: Field) -> Result<()> {
    let Some(value) = value.filter(|value| **value != Value::Null) else { return Ok(()) };
    let text = value.to_js_string().to_string();
    let parts: Vec<&str> = text.split([',', '，']).map(crate::js::js_trim).filter(|part| !part.is_empty()).collect();
    let valid = |part: &&str| {
        let digits = |text: &str| (1..=2).contains(&text.len()) && text.bytes().all(|b| b.is_ascii_digit());
        part.split_once(':').is_some_and(|(hour, minute)| {
            digits(hour) && digits(minute) && minute.len() == 2 && number::string_to_number(hour) < 24.0 && number::string_to_number(minute) < 60.0
        })
    };
    if parts.len() > 6 || !parts.iter().all(valid) { Err(http_error(400, "自动更新时间要写成 09:00,18:00 这样")) } else { Ok(()) }
}

fn without_slashes_at_end(text: &str) -> &str {
    text.trim_end_matches('/')
}

fn is_yes(value: Field) -> bool {
    value.and_then(Value::as_str).is_some_and(|text| *text == *"是")
}

fn yes_no(yes: bool) -> &'static str {
    if yes { "是" } else { "否" }
}

fn normalize_ai(raw: &Obj) -> Obj {
    let text = |name: &str, fallback: &str| setting_text(raw.get(name), limit(AI_LIMITS, name), fallback);
    let base_url = text("baseUrl", DEFAULT_BASE_URL);
    let slashes = base_url.bytes().iter().rev().take_while(|b| **b == b'/').count();
    obj! {
        "enabled" => yes_no(is_yes(raw.get("enabled"))),
        "provider" => if raw.get("provider") == Some(&"zhipu".into()) { "zhipu" } else { "custom" },
        "baseUrl" => base_url.head(base_url.len16() - slashes),
        "model" => text("model", DEFAULT_MODEL),
        "lastTestAt" => text("lastTestAt", ""),
        "lastTestStatus" => text("lastTestStatus", NOT_TESTED),
    }
}

/// A key belongs to the place it was typed in for: another one of these and it is forgotten.
fn ai_endpoint(settings: &Obj) -> String {
    let endpoint = Url::parse(&settings.get("baseUrl").text_or_empty().to_utf8()).map(|url| without_slashes_at_end(url.as_str()).to_string());
    format!("{}|{}", settings.get("provider").text_or_empty().to_lower(), endpoint.unwrap_or_default())
}

fn check_ai_base_url(settings: &Obj) -> Result<()> {
    let url = Url::parse(&settings.get("baseUrl").text_or_empty().to_utf8()).map_err(|_| http_error(400, "invalid AI base URL"))?;
    if url.scheme() != "https" || !url.username().is_empty() || url.password().is_some_and(|password| !password.is_empty()) {
        return Err(http_error(400, "AI base URL must use HTTPS without embedded credentials"));
    }
    if settings.get("provider") == Some(&"zhipu".into()) && !url.host_str().is_some_and(|host| host.eq_ignore_ascii_case("open.bigmodel.cn")) {
        return Err(http_error(400, "Zhipu AI must use the official open.bigmodel.cn endpoint"));
    }
    Ok(())
}

fn normalize_tracking(raw: &Obj) -> Obj {
    let secret = |name: &str| raw.get(name).text_or_empty().trim();
    let text = |name: &str, fallback: &str| setting_text(raw.get(name), limit(TRACKING_LIMITS, name), fallback);
    let count = |name: &str| Some(raw.get(name).or_none().number()).filter(|count| !count.is_nan()).unwrap_or(0.0);
    let is = |name: &str, word: &str| raw.get(name) == Some(&word.into());
    obj! {
        "dhlApiEnabled" => yes_no(is_yes(raw.get("dhlApiEnabled"))),
        "dhlApiKey" => secret("dhlApiKey"),
        "fedexApiEnabled" => yes_no(is_yes(raw.get("fedexApiEnabled"))),
        "fedexApiKey" => secret("fedexApiKey"),
        "fedexApiSecret" => secret("fedexApiSecret"),
        "fedexEnv" => if is("fedexEnv", "prod") { "prod" } else { "test" },
        "autoDhlUpdate" => yes_no(!is("autoDhlUpdate", "否")),
        "autoRunTimes" => text("autoRunTimes", "09:00,18:00"),
        "lastCheckedAt" => text("lastCheckedAt", ""),
        "lastStatus" => text("lastStatus", NOT_ASKED),
        "lastDhlCheckedAt" => text("lastDhlCheckedAt", ""),
        "lastDhlStatus" => text("lastDhlStatus", NOT_ASKED),
        "lastFedexCheckedAt" => text("lastFedexCheckedAt", ""),
        "lastFedexStatus" => text("lastFedexStatus", NOT_ASKED),
        "lastAutoRunAt" => text("lastAutoRunAt", ""),
        "lastAutoRunSlot" => text("lastAutoRunSlot", ""),
        "lastAutoOkCount" => count("lastAutoOkCount"),
        "lastAutoFailCount" => count("lastAutoFailCount"),
    }
}

/// 设置 › PI 抬头: the company header, payment details and terms printed on the PROFORMA INVOICE a customer gets. No validDays,
/// no date until which it is valid.
fn normalize_pi(raw: &Obj) -> Obj {
    let text = |name: &str| setting_text(raw.get(name), limit(PI_LIMITS, name), "");
    let days = raw.get("validDays").map_or(15.0, |days| days.to_number().floor());
    let logo = raw.get("logo").and_then(Value::as_str).filter(|logo| logo.len16() <= MAX_LOGO && is_logo(logo));
    obj! {
        "companyName" => text("companyName"),
        "address" => text("address"),
        "phone" => text("phone"),
        "email" => text("email"),
        "validDays" => if days > 0.0 && days < 1000.0 { number::number_to_string(days) } else { String::new() },
        "paymentInfo" => text("paymentInfo"),
        "terms" => text("terms"),
        "logo" => logo.cloned().unwrap_or_default(),
    }
}

fn is_logo(text: &JsStr) -> bool {
    text.as_str().is_some_and(|text| is_data_picture(text, usize::MAX))
}

/// `sk-******xyz`
pub fn mask_secret(value: &JsStr) -> JsStr {
    let text = value.trim();
    let end = isize::MAX;
    match text.len16() {
        0 => JsStr::new(),
        1..=6 => text![text.head(1), "***", text.slice(-1, end)],
        _ => text![text.head(3), "******", text.slice(-3, end)],
    }
}

/// `{ ...base, ...more }`
fn merged(base: &Obj, more: &Obj) -> Obj {
    let mut both = base.clone();
    for (name, value) in more.iter() {
        both.set(name, value);
    }
    both
}

fn pretty(settings: &Obj) -> String {
    json::stringify_pretty(&settings.clone().into())
}

/// The folders have to be there: `Storage::ensure` first.
pub struct AppSettings<'a> {
    ai_file: String,
    tracking_file: String,
    pi_file: String,
    ai_key_file: String,
    tracking_secrets_file: String,
    paths: &'a Paths,
}

impl<'a> AppSettings<'a> {
    pub fn new(paths: &'a Paths) -> Self {
        AppSettings {
            ai_file: node::join(&paths.support_dir, "ai-settings.json"),
            tracking_file: node::join(&paths.support_dir, "tracking-settings.json"),
            pi_file: node::join(&paths.support_dir, "pi-settings.json"),
            ai_key_file: node::join(&paths.secrets_dir, "ai-api-key"),
            tracking_secrets_file: node::join(&paths.secrets_dir, "tracking-credentials.json"),
            paths,
        }
    }

    pub fn ai_usage_file(&self) -> String {
        node::join(&self.paths.support_dir, "ai-usage.json")
    }

    // ---- AI ----

    fn saved_ai_key(&self) -> JsStr {
        let read = || -> Result<JsStr> {
            node::chmod(&self.ai_key_file, 0o600)?;
            Ok(JsStr::from_utf8_lossy(&node::read(&self.ai_key_file)?).trim())
        };
        if node::exists(&self.ai_key_file) { read().unwrap_or_default() } else { JsStr::new() }
    }

    /// The key of the environment, or the saved one.
    pub fn ai_key(&self) -> JsStr {
        let set = std::env::var_os("AI_API_KEY").map(|key| key.to_string_lossy().into_owned()).unwrap_or_default();
        if set.is_empty() { self.saved_ai_key() } else { set.into() }
    }

    fn write_ai_key(&self, value: &JsStr) -> Result<()> {
        let key = value.trim();
        if key.is_empty() {
            let _ = node::remove(&self.ai_key_file);
            return Ok(());
        }
        atomic_write(&self.ai_key_file, format!("{key}\n").as_bytes())
    }

    /// The key used to stand in the settings file.
    pub fn move_old_ai_key(&self) -> Result<()> {
        if !node::exists(&self.ai_file) {
            return Ok(());
        }
        let Ok(Value::Obj(raw)) = read_json(&self.ai_file) else { return Ok(()) };
        if !raw.has("apiKey") {
            return Ok(());
        }
        let old = raw.get("apiKey").text_or_empty().trim();
        if !old.is_empty() && self.saved_ai_key().is_empty() {
            self.write_ai_key(&old)?;
            if self.saved_ai_key() != old {
                return Err(Error::new("AI API key migration verification failed"));
            }
        }
        atomic_write(&self.ai_file, pretty(&normalize_ai(&raw)).as_bytes())
    }

    pub fn ai(&self) -> Obj {
        let saved = if node::exists(&self.ai_file) { read_json(&self.ai_file).ok() } else { None };
        match saved {
            Some(saved) if saved != Value::Null => normalize_ai(saved.as_obj().unwrap_or(&Obj::new())),
            _ => normalize_ai(&Obj::new()),
        }
    }

    /// For the page: with a mask instead of the key.
    pub fn public_ai(&self, settings: &Obj) -> Obj {
        let key = self.ai_key();
        merged(settings, &obj! { "apiKeySaved" => !key.is_empty(), "apiKeyMask" => mask_secret(&key) })
    }

    pub fn write_ai(&self, incoming: &Obj) -> Result<Obj> {
        let current = self.ai();
        let next = normalize_ai(&merged(&current, incoming));
        check_ai_base_url(&next)?;
        let key = incoming.get("apiKey").text_or_empty().trim();
        if ai_endpoint(&current) != ai_endpoint(&next) {
            self.write_ai_key(&JsStr::new())?;
        }
        atomic_write(&self.ai_file, pretty(&next).as_bytes())?;
        if !key.is_empty() {
            self.write_ai_key(&key)?;
        }
        Ok(self.public_ai(&next))
    }

    // ---- carriers ----

    /// Nothing when there is no file or it cannot be read, all three otherwise.
    fn tracking_secrets(&self) -> Obj {
        let read = || -> Result<Obj> {
            node::chmod(&self.tracking_secrets_file, 0o600)?;
            let raw = read_json(&self.tracking_secrets_file)?;
            Ok(TRACKING_SECRETS.iter().map(|name| (*name, raw.get(name).text_or_empty().trim())).collect())
        };
        if node::exists(&self.tracking_secrets_file) { read().unwrap_or_default() } else { Obj::new() }
    }

    /// Carrier credentials live in secrets/ beside the AI key, not in the plain settings file.
    pub fn move_old_tracking_secrets(&self) -> Result<()> {
        if !node::exists(&self.tracking_file) {
            return Ok(());
        }
        let Ok(Value::Obj(mut raw)) = read_json(&self.tracking_file) else { return Ok(()) };
        if !TRACKING_SECRETS.iter().any(|name| raw.has(name)) {
            return Ok(());
        }
        let stored = self.tracking_secrets();
        let secrets: Obj = TRACKING_SECRETS.iter().map(|name| (*name, stored.get(name).or_none().map_or_else(|| raw.get(name).text_or_empty().trim(), Value::to_js_string))).collect();
        atomic_write(&self.tracking_secrets_file, pretty(&secrets).as_bytes())?;
        if self.tracking_secrets() != secrets {
            return Err(Error::new("tracking credential migration verification failed"));
        }
        for name in TRACKING_SECRETS {
            raw.remove(name);
        }
        atomic_write(&self.tracking_file, pretty(&raw).as_bytes())
    }

    /// With the credentials: not for the page.
    pub fn tracking(&self) -> Obj {
        let saved = if node::exists(&self.tracking_file) { read_json(&self.tracking_file).ok() } else { None };
        let saved = saved.as_ref().and_then(Value::as_obj).cloned().unwrap_or_default();
        normalize_tracking(&merged(&saved, &self.tracking_secrets()))
    }

    /// For the page: with masks instead of the credentials.
    pub fn public_tracking(settings: &Obj) -> Obj {
        let mut public = settings.clone();
        for name in TRACKING_SECRETS {
            public.set(format!("{name}Saved"), settings.get(name).truthy());
        }
        for name in TRACKING_SECRETS {
            public.set(format!("{name}Mask"), mask_secret(&settings.get(name).text_or_empty()));
        }
        for name in TRACKING_SECRETS {
            public.set(name, "");
        }
        public
    }

    pub fn write_tracking(&self, incoming: &Obj) -> Result<Obj> {
        let next = normalize_tracking(&merged(&self.tracking(), incoming));
        let secrets: Obj = TRACKING_SECRETS.iter().map(|name| (*name, next.get(name))).collect();
        atomic_write(&self.tracking_secrets_file, pretty(&secrets).as_bytes())?;
        let mut open = next.clone();
        for name in TRACKING_SECRETS {
            open.remove(name);
        }
        atomic_write(&self.tracking_file, pretty(&open).as_bytes())?;
        Ok(Self::public_tracking(&next))
    }

    /// From the page: a credential left empty is the one that is saved.
    pub fn write_tracking_from_page(&self, body: &Obj) -> Result<Obj> {
        let current = self.tracking();
        let mut next = body.clone();
        for name in TRACKING_SECRETS {
            if next.get(name).text_or_empty().trim().is_empty() && current.get(name).truthy() {
                next.set(name, current.get(name));
            }
        }
        self.write_tracking(&next)
    }

    // ---- PI ----

    /// A broken file is an error and not "never filled in": saving would then wipe out the header that is there.
    pub fn pi(&self) -> Result<Obj> {
        if !node::exists(&self.pi_file) {
            return Ok(normalize_pi(&Obj::new()));
        }
        match read_json(&self.pi_file) {
            Ok(Value::Obj(raw)) => Ok(normalize_pi(&raw)),
            _ => Err(Error::new("PI 抬头的设置文件（pi-settings.json）读不出来")),
        }
    }

    pub fn write_pi(&self, incoming: &Obj) -> Result<Obj> {
        if incoming.get("logo").or_none().is_some_and(|logo| !is_logo(&logo.to_js_string())) {
            return Err(http_error(400, "logo 要用 PNG、JPG 或 WebP 图片"));
        }
        let next = normalize_pi(&merged(&self.pi()?, incoming));
        atomic_write(&self.pi_file, pretty(&next).as_bytes())?;
        Ok(next)
    }
}
