//! The server: its settings from the environment, and the routes (server.js).
use crate::ai_usage::AiUsage;
use crate::app_settings::{self, AppSettings};
use crate::company_login::CompanyLogin;
use crate::costs::Costs;
use crate::db::Db;
use crate::error::{Error, Result, friendly_save_error, http_error};
use crate::guard::{Guard, check_fetch_site, check_json_content_type, read_body, read_json_body, respond, respond_json};
use crate::http::{Body, Request, Response};
use crate::js::{JsStr, Maybe, Obj, Value, date, number, uri};
use crate::my_tasks::MyTasks;
use crate::storage::{Paths, Storage, support_dir};
use crate::subscriptions::Subscriptions;
use crate::whatsapp::WhatsApp;
use crate::{feishu_settings, lark_cli, node, obj, ui_prefs};
use std::process::Stdio;
use std::sync::{Mutex, MutexGuard, PoisonError};
use url::Url;

const PAGE: &str = "/trade-order-system.html";
/// What works before the login: the login page's own calls, and the preferences of the page (theme, size), which are no
/// business data. Every other /api/* route and the pictures answer 401 login_required.
const OPEN_BEFORE_LOGIN: [&str; 5] = ["/api/login", "/api/login/code", "/api/login/verify", "/api/login/logout", "/api/ui-prefs"];

fn env(name: &str) -> String {
    std::env::var_os(name).map(|value| value.to_string_lossy().into_owned()).unwrap_or_default()
}

/// The page, and what else the app brings along: beside this program in the app, in a folder above it in the repository.
fn find_resources() -> String {
    let program = std::env::current_exe().and_then(std::fs::canonicalize).unwrap_or_default();
    let beside = program.parent().map(|dir| dir.to_string_lossy().into_owned()).unwrap_or_default();
    let holds_page = |dir: &&std::path::Path| dir.join("trade-order-system.html").exists();
    program.ancestors().skip(1).find(holds_page).map_or(beside, |dir| dir.to_string_lossy().into_owned())
}

pub struct App {
    pub port: u16,
    guard: Guard,
    instance_nonce: String,
    html_file: String,
    app_updated_at: Option<String>,
    login: CompanyLogin,
    storage: Mutex<Storage>,
}

/// A query parameter, `""` when it is missing.
fn query(url: &Url, name: &str) -> String {
    url.query_pairs().find(|(key, _)| key == name).map(|(_, value)| value.into_owned()).unwrap_or_default()
}

impl App {
    pub fn from_env() -> App {
        let set_port = env("TRADE_APP_PORT");
        let port = if set_port.is_empty() { 47828.0 } else { number::string_to_number(&set_port) };
        let resources_dir = find_resources();
        let html_file = node::join(&resources_dir, "trade-order-system.html");
        let paths = Paths::new(&support_dir(), &resources_dir);
        let random_unless = |value: String, bytes: &[u8]| if value.is_empty() { node::base64url(bytes) } else { value };
        let in_app = resources_dir.ends_with(".app/Contents/Resources");
        let allowed = (!in_app && !env("TRADE_LOGIN_ALLOWED_EMAILS").is_empty())
            .then(|| env("TRADE_LOGIN_ALLOWED_EMAILS").split(',').map(|email| email.trim().to_string()).filter(|email| !email.is_empty()).collect());
        let required = match env("TRADE_LOGIN_REQUIRED").as_str() {
            "1" => true,
            "0" => false,
            _ => in_app,
        };
        App {
            port: if (0.0..65536.0).contains(&port) { port as u16 } else { 0 },
            guard: Guard::new(port as u16, &random_unless(env("TRADE_API_TOKEN"), &node::random_bytes::<32>())),
            instance_nonce: random_unless(env("TRADE_INSTANCE_NONCE"), &node::random_bytes::<24>()),
            app_updated_at: node::mtime_ms(&html_file).map(date::iso_string),
            html_file,
            login: CompanyLogin::new(node::join(&paths.secrets_dir, "company-login.json"), required, allowed),
            storage: Mutex::new(Storage::new(paths)),
        }
    }

    pub fn storage(&self) -> MutexGuard<'_, Storage> {
        self.storage.lock().unwrap_or_else(|poisoned: PoisonError<_>| {
            // A request ended in the middle of something. What it had not committed is taken back.
            self.storage.clear_poison();
            let storage = poisoned.into_inner();
            if let Some(database) = &storage.database {
                database.leave_transaction();
            }
            storage
        })
    }

    /// Keys that older versions wrote into the settings files go into secrets/.
    pub fn move_old_keys(&self) -> Result<()> {
        let mut storage = self.storage();
        storage.ensure()?;
        let settings = AppSettings::new(&storage.paths);
        settings.move_old_ai_key()?;
        if let Err(error) = settings.move_old_tracking_secrets() {
            eprintln!("Tracking credential migration skipped: {}", error.message);
        }
        Ok(())
    }

    /// Opens the page in the default browser, unless the Mac app shows it.
    pub fn open_page(&self) {
        if env("TRADE_APP_NO_OPEN") != "1" {
            let token = uri::encode_component(self.guard.token());
            open_detached(&[&format!("http://127.0.0.1:{}{PAGE}?token={token}#dashboard", self.port)]);
        }
    }

    pub fn handle(&self, request: &Request, body: &mut Body) -> Response {
        self.route(request, body).unwrap_or_else(|error| failure(&error))
    }

    fn route(&self, request: &Request, body: &mut Body) -> Result<Response> {
        let base = format!("http://127.0.0.1:{}", self.port);
        let url = Url::parse(&base).and_then(|base| base.join(&request.target)).map_err(|_| Error::new("Invalid URL"))?;
        self.guard.check_host(request)?;
        self.guard.check_origin(request)?;
        check_fetch_site(request)?;
        let path = url.path();
        let get = request.method == "GET";
        let page = get && (path == "/" || path == PAGE);
        if page && url.query_pairs().any(|(key, _)| key == "token") {
            return self.exchange_token(&url);
        }
        if get && path == "/api/health" {
            return self.health(request, &url);
        }
        let resource = get && !path.starts_with("/api/");
        if !self.guard.is_authorized(request) && !(resource && self.guard.has_page_session(request)) {
            return Err(http_error(401, "API session token required"));
        }
        check_json_content_type(request, path)?;
        let gated = path.starts_with("/attachments/") || (path.starts_with("/api/") && !OPEN_BEFORE_LOGIN.contains(&path));
        if gated && !self.login.is_open() {
            return Err(http_error(401, "请先登录 OTS").details(obj! { "code" => "login_required" }));
        }
        if page {
            let html = JsStr::from_utf8_lossy(&node::read(&self.html_file)?);
            let prefs = ui_prefs::read(&self.storage().paths.ui_prefs);
            return Ok(respond(200, ui_prefs::page_with_prefs(&html.to_utf8(), &prefs), "text/html; charset=utf-8"));
        }
        if get && path.starts_with("/attachments/") {
            return self.attachment(&path["/attachments/".len()..]);
        }
        if let Some(answer) = self.stores(&request.method, path, &url, body)? {
            return Ok(respond_json(200, &answer));
        }
        if let Some(answer) = self.settings(&request.method, path, &url, body)? {
            return Ok(respond_json(200, &answer));
        }
        match (request.method.as_str(), path) {
            ("GET", "/api/login") => {
                let mut answer = obj! { "ok" => true };
                for (key, value) in self.login.status().iter() {
                    answer.set(key, value);
                }
                Ok(respond_json(200, &answer))
            }
            ("POST", "/api/ui-prefs") => {
                let changes = read_json_body(body, path, false)?;
                ui_prefs::write(&self.storage().paths.ui_prefs, changes.get("set"))?;
                Ok(respond_json(200, &obj! { "ok" => true }))
            }
            ("GET", "/api/revision") => {
                let mut storage = self.storage();
                storage.ensure()?;
                Ok(respond_json(200, &obj! { "ok" => true, "revision" => storage.current_revision() }))
            }
            _ if NOT_PORTED.contains(&format!("{} {path}", request.method).as_str()) => {
                // The limits of the body are checked already.
                read_body(body, path)?;
                Ok(respond_json(501, &obj! { "ok" => false, "message" => "not ported yet" }))
            }
            _ => Ok(respond_json(404, &obj! { "ok" => false, "message" => "not found" })),
        }
    }

    /// Renewals, costs, tasks and the WhatsApp chats: what is kept in tables of its own.
    fn stores(&self, method: &str, path: &str, url: &Url, body: &mut Body) -> Result<Option<Obj>> {
        type Prepare = fn(&Db) -> Result<()>;
        const SUBSCRIPTIONS: (&str, Prepare) = ("续费", Subscriptions::prepare);
        const COSTS: (&str, Prepare) = ("费用", Costs::prepare);
        const MY_TASKS: (&str, Prepare) = ("任务", MyTasks::prepare);
        const WHATSAPP: (&str, Prepare) = ("聊天", WhatsApp::prepare);
        type Write = fn(&Db, &Obj) -> Result<Obj>;
        let ((name, prepare), write): (_, Write) = match (method, path) {
            ("GET", "/api/subscriptions") => return self.storage().store(SUBSCRIPTIONS.0, SUBSCRIPTIONS.1).and_then(|db| Subscriptions::new(db).list()).map(Some),
            ("GET", "/api/costs") => return self.storage().store(COSTS.0, COSTS.1).and_then(|db| Costs::new(db).list()).map(Some),
            ("GET", "/api/my-tasks") => return self.storage().store(MY_TASKS.0, MY_TASKS.1).and_then(|db| MyTasks::new(db).list()).map(Some),
            ("GET", "/api/whatsapp/messages") => {
                let mut storage = self.storage();
                let db = storage.store(WHATSAPP.0, WHATSAPP.1)?;
                return WhatsApp::new(db).messages(&query(url, "customer"), &query(url, "before"), 50).map(Some);
            }
            ("POST", "/api/subscriptions/save") => (SUBSCRIPTIONS, |db, body| {
                // baseUpdatedAt and restore travel next to the item.
                let item = body.get("item");
                let version_of_item = || item.filter(|item| item.get("id").truthy()).and_then(|item| item.get("updatedAt")).and_then(Value::as_str);
                let base = body.get("baseUpdatedAt").and_then(Value::as_str).or_else(version_of_item);
                Subscriptions::new(db).save(item, base, body.get("restore") == Some(&Value::Bool(true)))
            }),
            ("POST", "/api/subscriptions/delete") => (SUBSCRIPTIONS, |db, body| Subscriptions::new(db).remove(body)),
            ("POST", "/api/subscriptions/rate") => (SUBSCRIPTIONS, |db, body| Subscriptions::new(db).set_rate(body)),
            ("POST", "/api/subscriptions/wallet") => (SUBSCRIPTIONS, |db, body| Subscriptions::new(db).set_wallet(body)),
            ("POST", "/api/subscriptions/options") => (SUBSCRIPTIONS, |db, body| Subscriptions::new(db).set_options(body)),
            ("POST", "/api/costs/save") => (COSTS, |db, body| Costs::new(db).save(body)),
            ("POST", "/api/costs/save-many") => (COSTS, |db, body| Costs::new(db).save_many(body)),
            ("POST", "/api/costs/delete") => (COSTS, |db, body| Costs::new(db).remove(body)),
            ("POST", "/api/costs/month") => (COSTS, |db, body| Costs::new(db).set_month(body)),
            ("POST", "/api/my-tasks/save") => (MY_TASKS, |db, body| MyTasks::new(db).save(body)),
            ("POST", "/api/my-tasks/move") => (MY_TASKS, |db, body| MyTasks::new(db).move_task(body)),
            ("POST", "/api/my-tasks/delete") => (MY_TASKS, |db, body| MyTasks::new(db).remove(body)),
            ("POST", "/api/my-tasks/reschedule") => (MY_TASKS, |db, body| MyTasks::new(db).reschedule(body)),
            ("POST", "/api/my-tasks/columns/save") => (MY_TASKS, |db, body| MyTasks::new(db).save_column(body)),
            ("POST", "/api/my-tasks/columns/delete") => (MY_TASKS, |db, body| MyTasks::new(db).remove_column(body)),
            ("POST", "/api/my-tasks/categories/rename") => (MY_TASKS, |db, body| MyTasks::new(db).rename_category(body)),
            _ => return Ok(None),
        };
        let body = read_json_body(body, path, false)?;
        let mut storage = self.storage();
        let mut answer = write(storage.store(name, prepare)?, &body)?;
        // R4: storage.automatic_backup()
        answer.set("backup", obj! { "ok" => false, "message" => "not ported yet" });
        Ok(Some(answer))
    }

    /// The settings that lie in files of their own, and the ledger of the AI.
    fn settings(&self, method: &str, path: &str, url: &Url, body: &mut Body) -> Result<Option<Obj>> {
        let known = matches!(path, "/api/ai-settings" | "/api/tracking-settings" | "/api/pi-settings" | "/api/feishu-settings");
        let body = match method {
            "POST" if known => read_json_body(body, path, false)?,
            "GET" if known || path == "/api/ai-usage" => Obj::new(),
            _ => return Ok(None),
        };
        match (method, path) {
            ("POST", "/api/ai-settings") => app_settings::check_fields(&body, app_settings::AI_LIMITS)?,
            ("POST", "/api/tracking-settings") => {
                app_settings::check_fields(&body, app_settings::TRACKING_LIMITS)?;
                app_settings::check_run_times(body.get("autoRunTimes"))?;
            }
            ("POST", "/api/pi-settings") => app_settings::check_fields(&body, app_settings::PI_LIMITS)?,
            _ => {}
        }
        let mut storage = self.storage();
        if !matches!(path, "/api/feishu-settings" | "/api/ai-usage") {
            storage.ensure()?;
        }
        let settings = AppSettings::new(&storage.paths);
        let pi = |settings: Obj| obj! { "ok" => true, "settings" => settings };
        Ok(Some(match (method, path) {
            ("GET", "/api/ai-settings") => settings.public_ai(&settings.ai()),
            ("POST", "/api/ai-settings") => settings.write_ai(&body)?,
            ("GET", "/api/tracking-settings") => AppSettings::public_tracking(&settings.tracking()),
            ("POST", "/api/tracking-settings") => settings.write_tracking_from_page(&body)?,
            ("GET", "/api/pi-settings") => pi(settings.pi()?),
            ("POST", "/api/pi-settings") => pi(settings.write_pi(&body)?),
            ("POST", "/api/feishu-settings") => {
                feishu_settings::write(&storage.paths.feishu_settings, &body)?;
                feishu_status(&storage)
            }
            ("GET", "/api/feishu-settings") => feishu_status(&storage),
            _ => {
                let used = AiUsage::new(&settings.ai_usage_file()).read(&query(url, "page"), &query(url, "model"), &query(url, "host"));
                let mut answer = obj! { "ok" => used.is_ok() };
                match &used {
                    Ok(used) => used.iter().for_each(|(name, value)| answer.set(name, value)),
                    Err(_) => answer.set("message", "AI 费用记录无法读取，原始记录已保留。"),
                }
                answer
            }
        }))
    }

    /// The Mac app opens the page with the token in its address. The page gets it back behind the `#`, which is never sent
    /// to a server or named as a referrer, and a cookie for its pictures.
    fn exchange_token(&self, url: &Url) -> Result<Response> {
        if !self.guard.token_matches(&query(url, "token")) {
            return Err(http_error(401, "invalid API session token"));
        }
        let mut rest = url::form_urlencoded::Serializer::new(String::new());
        rest.extend_pairs(url.query_pairs().filter(|(key, _)| key != "token"));
        let rest = rest.finish();
        let search = if rest.is_empty() { String::new() } else { format!("?{rest}") };
        let mut response = respond(303, "", "text/plain; charset=utf-8");
        response.headers.push(("Location", format!("{PAGE}{search}#ots-token={}", uri::encode_component(self.guard.token()))));
        response.headers.push(("Set-Cookie", self.guard.session_cookie()));
        Ok(response)
    }

    fn health(&self, request: &Request, url: &Url) -> Result<Response> {
        let mut storage = self.storage();
        let opened = storage.mode == "sqlite";
        let (ok, message) = if opened {
            let integrity = storage.recent_integrity()?;
            (integrity.ok, integrity.message)
        } else {
            (false, if storage.error.is_empty() { storage.mode.to_string() } else { storage.error.clone() })
        };
        let mut health = obj! {
            "ok" => ok,
            "appUpdatedAt" => self.app_updated_at.as_ref(),
            "storageMode" => storage.mode,
            "storageRevision" => storage.current_revision(),
        };
        let challenge = query(url, "challenge");
        if (32..=128).contains(&challenge.len()) && challenge.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)) {
            health.set("proof", self.guard.health_proof(&self.instance_nonce, &challenge));
        }
        // The nonce tells the Mac app that this is the server it started. Only a request with the token gets it, or another
        // program could pass for this one.
        if self.guard.is_authorized(request) {
            health.set("instanceNonce", &self.instance_nonce);
            health.set("storageError", &storage.error);
            health.set("integrity", obj! { "ok" => ok, "message" => message });
            let paths = &storage.paths;
            health.set("dataFile", if opened { &paths.database_file } else { &paths.data_file });
            health.set("legacyJsonFile", if node::exists(&paths.data_file) { paths.data_file.as_str() } else { "" });
            health.set("backupDir", &storage.backup_dir);
            health.set("backups", storage.backup_summary()?);
            health.set("counts", if ok { Value::Obj(storage.counts()?) } else { Value::Null });
            let migration = if opened {
                Value::Obj(obj! {
                    "migratedAt" => storage.metadata("migrated_at")?,
                    "source" => storage.metadata("migration_source")?,
                    "archive" => storage.metadata("migration_archive")?,
                    "counts" => storage.metadata("migration_counts")?,
                })
            } else {
                Value::Null
            };
            health.set("migration", migration);
        } else {
            health.set("integrity", obj! { "ok" => ok, "message" => if ok { "ok" } else { "storage unavailable" } });
        }
        Ok(respond_json(if ok { 200 } else { 500 }, &health))
    }

    fn attachment(&self, encoded: &str) -> Result<Response> {
        let mut storage = self.storage();
        storage.ensure()?;
        let relative = uri::decode_component(encoded).ok_or_else(|| http_error(400, "invalid attachment path"))?;
        let root = node::resolve(&storage.paths.attachments_dir, "");
        drop(storage);
        let target = node::resolve(&root, &relative.to_utf8());
        if !target.starts_with(&format!("{root}/")) || !node::is_file(&target) {
            return Ok(respond_json(404, &obj! { "ok" => false, "message" => "attachment not found" }));
        }
        let content_type = match node::extname(&target).to_ascii_lowercase().as_str() {
            ".avif" => "image/avif",
            ".webp" => "image/webp",
            ".png" => "image/png",
            ".jpg" | ".jpeg" => "image/jpeg",
            _ => "application/octet-stream",
        };
        Ok(respond(200, node::read(&target)?, content_type))
    }
}

/// What the settings page may know about Feishu.
fn feishu_status(storage: &Storage) -> Obj {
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

/// Opens a folder, a file or an address with /usr/bin/open and does not wait for it.
pub fn open_detached(args: &[&str]) {
    let started = node::command("/usr/bin/open").args(args).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null()).spawn();
    match started {
        Ok(mut child) => {
            std::thread::spawn(move || child.wait());
        }
        Err(error) => eprintln!("open failed: {}", node::system_error(&error, "spawn", "/usr/bin/open").code),
    }
}

fn failure(error: &Error) -> Response {
    let status = error.status.unwrap_or(500);
    let friendly = if status >= 500 { friendly_save_error(error) } else { None };
    let message = if error.message.is_empty() { "internal server error".into() } else { error.message.clone() };
    let mut answer = obj! { "ok" => false, "message" => friendly.map_or(message, |(_, text)| text.into()) };
    if let Some((code, _)) = friendly {
        answer.set("code", code);
        answer.set("detail", error.message.head(200));
    }
    for (key, value) in error.details.iter().flat_map(|details| details.iter()) {
        answer.set(key, value);
    }
    if let Some(revision) = error.current_revision {
        answer.set("currentRevision", revision);
    }
    let mut response = respond_json(status, &answer);
    if status == 401 {
        response.headers.push(("WWW-Authenticate", "Bearer".into()));
    }
    response
}

/// Routes the Node server has and this one does not yet. scripts/server-diff.js counts them and compares the rest.
const NOT_PORTED: &[&str] = &[
    "GET /api/backup-settings",
    "GET /api/backups",
    "GET /api/daily-brief",
    "GET /api/data",
    "GET /api/ecb-rates",
    "GET /api/laicai-sync",
    "GET /api/order-notification",
    "GET /api/storage-usage",
    "GET /api/track",
    "GET /api/try-cny-rate",
    "GET /api/usd-cny-rate",
    "POST /api/ai-chat",
    "POST /api/api-status",
    "POST /api/attachments",
    "POST /api/backup-before-change",
    "POST /api/backup-preview",
    "POST /api/backup-settings",
    "POST /api/check-attachments",
    "POST /api/choose-backup-folder",
    "POST /api/daily-brief",
    "POST /api/delete-attachments",
    "POST /api/export-file",
    "POST /api/feishu-test",
    "POST /api/laicai-sync/answer",
    "POST /api/laicai-sync/retry",
    "POST /api/laicai-sync/switch",
    "POST /api/laicai-sync/trial",
    "POST /api/login/code",
    "POST /api/login/logout",
    "POST /api/login/verify",
    "POST /api/manual-backup",
    "POST /api/open-attachment-folder",
    "POST /api/open-data-folder",
    "POST /api/open-url",
    "POST /api/order-notification",
    "POST /api/restore-backup",
    "POST /api/save",
];
