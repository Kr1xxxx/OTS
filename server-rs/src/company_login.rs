//! Logging in to OTS with a company mailbox, through 来财 (laicrm.com, the company's cloud CRM; company-login.js).
//!
//! 来财 already logs in its desktop apps by mail: `code` sends a 6-digit code to an active member of the company, `login` trades
//! the code for a device token, and the computer shows up among the member's devices there. OTS uses the same door, and lets in
//! fewer people than 来财 does. The token stays in secrets/ until the person logs out or 来财 says that it is no longer valid;
//! without a network OTS opens as before.
use crate::error::{Result, http_error};
use crate::file_store::{atomic_write, read_json};
use crate::js::{JsStr, Maybe, Obj, Value, date, json, number};
use crate::outbound::{Failure, JsonAnswer, Options, request_json};
use crate::store_fields::Field;
use crate::{node, obj, regex};
use sha2::{Digest, Sha256};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::Duration;

const LAICAI: &str = "https://laicrm.com/api/device/";
/// SHA-256 of the addresses that may log in. The repository is public and the owner does not want the address in it.
const ALLOWED: [&str; 1] = ["637c78fa52342678257c00d3c3d256b2dc59ad5ebfb3f61995d98d40f70f4e6b"];

/// What the server decides about the login when it starts.
pub struct Setup {
    pub file: String,
    /// Only the app the owner runs asks for a login; tests and a server started by hand do not.
    pub required: bool,
    /// Replaces the built-in list of addresses.
    pub allowed: Option<Vec<String>>,
    /// Another address of 来财's device API, for a stand-in.
    pub laicai: Option<String>,
    pub app_version: String,
}

pub struct CompanyLogin {
    file: String,
    required: bool,
    hashes: Vec<String>,
    laicai: String,
    app_version: String,
    run: Mutex<Run>,
}

/// What this run of the server knows. Its lock also keeps two requests from writing the file at once.
#[derive(Default)]
struct Run {
    /// 来财 has been asked whether the token still counts, or is being asked: once per start.
    checked: bool,
    /// The login 来财 stopped accepting during this run: the file forgets it at once (the next start asks for a code), but this
    /// run stays open until OTS restarts, so edits made since opening still save.
    kept: Option<Record>,
}

#[derive(Clone, Default)]
struct Record {
    email: JsStr,
    name: JsStr,
    device_id: String,
    token: String,
    logged_in_at: JsStr,
}

fn norm_email(email: &JsStr) -> JsStr {
    email.trim().to_lower()
}

fn email_hash(email: &JsStr) -> String {
    crate::node::hex(&Sha256::digest(norm_email(email).to_utf8().as_bytes()))
}

fn valid_token(token: &JsStr) -> bool {
    regex!("^[A-Za-z0-9_-]{43}$").find(&token.to_utf8()).is_some()
}

fn valid_device_id(id: &JsStr) -> bool {
    regex!("^[0-9a-f-]{36}$").find(&id.to_utf8()).is_some()
}

/// 来财's answer to a request for a code or a login, in words for the page.
fn refused(status: u16, data: &Value) -> crate::error::Error {
    let wait = Some(data.get("retry_after_s").number()).filter(|seconds| seconds.is_finite() && *seconds > 0.0).map(|seconds| (seconds / 60.0).ceil());
    let reason = data.get("error").and_then(Value::as_str).and_then(JsStr::as_str).unwrap_or_default();
    match reason {
        "bad_email" => http_error(400, "邮箱格式不对"),
        "bad_code" => http_error(400, "验证码不对或已过期，请再看一眼邮件，或重发一个"),
        "disabled" => http_error(403, "这个账号在来财已停用，请在来财成员页恢复后再登录"),
        "revoked" => http_error(403, "这台电脑在来财被停用了，请在来财成员页恢复后再登录"),
        "locked" => http_error(429, data.get("message").or_none().map_or_else(|| "今天试错次数太多，请明天再登录".into(), Value::to_js_string)),
        "rate" | "rate_limited" => {
            let later = wait.map_or("稍后".into(), |minutes| format!(" {} 分钟后", number::number_to_string(minutes)));
            http_error(429, format!("发得太频繁了，请{later}再试"))
        }
        _ => http_error(502, format!("来财暂时没有回应（{status}），请稍后再试")),
    }
}

fn unreachable(_: Failure) -> crate::error::Error {
    http_error(502, "连不上来财，请检查网络后再试")
}

/// The version of the app around the resources, `""` when there is none.
pub fn app_version(resources_dir: &str) -> String {
    let plist = node::read(&node::join(resources_dir, "../Info.plist")).unwrap_or_default();
    let plist = String::from_utf8_lossy(&plist);
    let found = regex!(r"<key>CFBundleShortVersionString<\/key>\s*<string>([^<]{1,20})<\/string>").find(&plist);
    found.and_then(|found| found.group(1)).map(|version| plist[version].to_string()).unwrap_or_default()
}

/// `^[^\s@]+@[^\s@]+\.[^\s@]+$`
fn looks_like_email(email: &str) -> bool {
    let Some((name, domain)) = email.split_once('@') else { return false };
    let plain = |text: &str| !text.is_empty() && !text.contains(|c| c == '@' || crate::js::is_js_space(c));
    plain(name) && plain(domain) && domain.char_indices().any(|(at, c)| c == '.' && at > 0 && at + 1 < domain.len())
}

impl CompanyLogin {
    pub fn new(setup: Setup) -> CompanyLogin {
        let hashes = match setup.allowed {
            Some(emails) => emails.iter().map(|email| email_hash(&email.into())).collect(),
            None => ALLOWED.iter().map(|hash| hash.to_string()).collect(),
        };
        let mut laicai = setup.laicai.unwrap_or_else(|| LAICAI.into());
        if !laicai.ends_with('/') {
            laicai.push('/');
        }
        CompanyLogin { file: setup.file, required: setup.required, hashes, laicai, app_version: setup.app_version, run: Mutex::default() }
    }

    fn run(&self) -> MutexGuard<'_, Run> {
        self.run.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// The address the page may ask a code for: nothing when allowed, else the sentence to show.
    fn email_problem(&self, email: &JsStr) -> Option<&'static str> {
        if email.is_empty() {
            return Some("请填写公司邮箱");
        }
        if email.len16() > 254 || !looks_like_email(&email.to_utf8()) {
            return Some("邮箱格式不对");
        }
        (!self.hashes.contains(&email_hash(email))).then_some("这个邮箱不能登录")
    }

    fn read(&self) -> Record {
        let Ok(raw) = read_json(&self.file) else { return Record::default() };
        let checked = |name: &str, valid: fn(&JsStr) -> bool| raw.get(name).map(Value::to_js_string).filter(valid).unwrap_or_default().to_string();
        Record {
            email: norm_email(&raw.get("email").text_or_empty()),
            name: raw.get("name").text_or_empty().head(40),
            device_id: checked("deviceId", valid_device_id),
            token: checked("token", valid_token),
            logged_in_at: raw.get("loggedInAt").text_or_empty(),
        }
    }

    fn write(&self, record: &Record) -> Result<()> {
        let record = obj! {
            "email" => &record.email,
            "name" => &record.name,
            "deviceId" => &record.device_id,
            "token" => &record.token,
            "loggedInAt" => &record.logged_in_at,
        };
        node::mkdir_all(node::dirname(&self.file))?;
        atomic_write(&self.file, json::stringify_pretty(&record.into()).as_bytes())
    }

    /// Logged in: a token for an address that is still on the list (an address taken off it is logged out).
    fn current(&self, run: &Run) -> Option<Record> {
        let record = self.read();
        if !record.token.is_empty() && self.email_problem(&record.email).is_none() { Some(record) } else { run.kept.clone() }
    }

    /// Keeps the device id and the address (the next login reuses them), drops the token.
    fn forget(&self) -> Result<()> {
        let record = self.read();
        if record.token.is_empty() { Ok(()) } else { self.write(&Record { token: String::new(), ..record }) }
    }

    pub fn is_open(&self) -> bool {
        !self.required || self.current(&self.run()).is_some()
    }

    /// No address is offered: the login page starts empty and names no domain (the owner, 2026-12-15). check: ask 来财 in the
    /// background whether the token still counts (the page's first call does). The answer never waits for it, so a slow or
    /// missing network does not hold up opening OTS; a revoked token logs out from the next start on.
    pub fn status(self: &Arc<Self>, check: bool) -> Obj {
        let mut run = self.run();
        let record = self.current(&run);
        if let Some(record) = record.clone().filter(|_| self.required && check && !run.checked) {
            run.checked = true;
            let login = self.clone();
            std::thread::spawn(move || {
                if !login.still_valid(&record) {
                    let mut run = login.run();
                    if login.read().token == record.token {
                        run.kept = Some(record);
                        if let Err(error) = login.forget() {
                            crate::log!("Login check: {}", error.message);
                        }
                    }
                }
            });
        }
        obj! {
            "required" => self.required,
            "loggedIn" => record.is_some(),
            "email" => record.as_ref().map(|record| record.email.clone()).unwrap_or_default(),
            "name" => record.map(|record| record.name).unwrap_or_default(),
        }
    }

    /// This route of 来财 checks the token before anything else and writes nothing. 401 or 403 means logged out or revoked;
    /// anything else, a timeout included, leaves the login as it is.
    fn still_valid(&self, record: &Record) -> bool {
        let headers = vec![("Authorization", format!("Bearer {}", record.token))];
        let options = Options { method: "HEAD", headers, timeout: Duration::from_secs(8), deadline: Duration::from_secs(10), ..Options::default() };
        !matches!(request_json(&format!("{}update/latest-mac.yml", self.laicai), &options), Ok(JsonAnswer { status: 401 | 403, .. }))
    }

    fn post(&self, name: &str, fields: &Obj, token: &str) -> std::result::Result<JsonAnswer, Failure> {
        let mut body = obj! { "v" => 1 };
        fields.iter().for_each(|(name, value)| body.set(name, value));
        let body = json::stringify_obj(&body);
        let mut headers = vec![("Content-Type", "application/json".into())];
        if !token.is_empty() {
            headers.push(("Authorization", format!("Bearer {token}")));
        }
        let options = Options { method: "POST", headers, body: Some(body.as_bytes()), timeout: Duration::from_secs(15), deadline: Duration::from_secs(20), ..Options::default() };
        request_json(&format!("{}{name}", self.laicai), &options)
    }

    fn allowed_email(&self, email: Field) -> Result<JsStr> {
        let email = norm_email(&email.text_or_empty());
        self.email_problem(&email).map_or(Ok(email), |problem| Err(http_error(400, problem)))
    }

    pub fn request_code(&self, email: Field) -> Result<Obj> {
        let email = self.allowed_email(email)?;
        let asked = obj! { "email" => &email, "platform" => "ots", "device" => obj! { "platform" => "ots" } };
        let answer = self.post("code", &asked, "").map_err(unreachable)?;
        if answer.status != 200 || answer.data.get("ok") != Some(&Value::Bool(true)) {
            return Err(refused(answer.status, &answer.data));
        }
        let resend = answer.data.get("resend_after_s").number();
        Ok(obj! { "ok" => true, "email" => email, "resendAfterS" => if resend.is_finite() && resend > 0.0 { resend.min(600.0) } else { 60.0 } })
    }

    pub fn verify(&self, email: Field, code: Field) -> Result<Obj> {
        let email = self.allowed_email(email)?;
        let code = regex!(r"\s+").replace_all(&code.text_or_empty().to_utf8(), "");
        if code.len() != 6 || !code.bytes().all(|b| b.is_ascii_digit()) {
            return Err(http_error(400, "验证码是 6 位数字"));
        }
        let device_name = JsStr::from(format!("OTS · {}", node::hostname())).head(40);
        let device = obj! { "name" => device_name, "app_version" => &self.app_version, "platform" => "ots" };
        let mut asked = obj! { "email" => &email, "code" => code, "platform" => "ots", "device" => device };
        let device_id = self.read().device_id;
        if !device_id.is_empty() {
            asked.set("device_id", device_id);
        }
        let answer = self.post("login", &asked, "").map_err(unreachable)?;
        let given = |name: &str, valid: fn(&JsStr) -> bool| answer.data.get(name).map(Value::to_js_string).filter(valid).filter(|_| answer.status == 200);
        let (Some(token), Some(device_id)) = (given("token", valid_token), given("device_id", valid_device_id)) else {
            return Err(refused(answer.status, &answer.data));
        };
        let name = answer.data.get("user").and_then(|user| user.get("name")).text_or_empty().head(40);
        let mut run = self.run();
        self.write(&Record {
            email: email.clone(),
            name: name.clone(),
            device_id: device_id.to_string(),
            token: token.to_string(),
            logged_in_at: date::now_iso().into(),
        })?;
        *run = Run { checked: true, kept: None };
        Ok(obj! { "ok" => true, "loggedIn" => true, "email" => email, "name" => name })
    }

    /// Logs out here at once; telling 来财 is best effort (offline, the token simply stays unused there).
    pub fn log_out(&self) -> Result<Obj> {
        let token = {
            let mut run = self.run();
            let token = self.read().token;
            run.kept = None;
            self.forget()?;
            token
        };
        if !token.is_empty() {
            let _ = self.post("logout", &Obj::new(), &token);
        }
        Ok(obj! { "ok" => true, "loggedIn" => false })
    }

    /// A request to 来财 in this Mac's name (laicai_sync.rs). The token is added here and never leaves this module; without a
    /// login the answer is the one 来财 would give.
    pub fn authorized(&self, name: &str, options: &Options) -> std::result::Result<JsonAnswer, Failure> {
        let record = self.current(&self.run());
        let Some(record) = record else { return Ok(JsonAnswer { status: 401, data: obj! { "error" => "login_required" }.into() }) };
        let mut options = options.clone();
        options.headers.push(("Authorization", format!("Bearer {}", record.token)));
        options.headers.push(("x-ots-version", self.app_version.clone()));
        request_json(&format!("{}{name}", self.laicai), &options)
    }
}
