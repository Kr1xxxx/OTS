//! lark-cli, the program on this Mac that talks to Feishu: finding it, running it, and turning its failures into something
//! the page can show (the first part of feishu-notify.js).
use crate::feishu_settings::FeishuSettings;
use crate::js::{JsStr, Maybe, Obj, Value, json, number};
use crate::store_fields::Field;
use crate::{js, node, regex};
use std::io::Read;
use std::os::unix::process::{CommandExt, ExitStatusExt};
use std::process::{Child, Stdio};
use std::sync::LazyLock;
use std::sync::mpsc::{RecvTimeoutError, channel};
use std::time::{Duration, Instant};

const OUTPUT_LIMIT: usize = 1024 * 1024;

/// A test may shorten it, never lengthen it.
static TIMEOUT: LazyLock<Duration> = LazyLock::new(|| {
    let set = Some(number::string_to_number(&env("OTS_LARK_TIMEOUT_MS"))).filter(|ms| !ms.is_nan() && *ms != 0.0);
    Duration::from_millis(set.unwrap_or(45000.0).clamp(200.0, 45000.0) as u64)
});

pub struct LarkCli {
    /// Where it was found; may be a link.
    pub path: String,
    /// The file itself.
    pub real: String,
    /// Installed through npm: a script that needs Node to run.
    pub is_script: bool,
}

fn env(name: &str) -> String {
    let value = std::env::var_os(name).map(|value| value.to_string_lossy().into_owned()).unwrap_or_default();
    js::js_trim(&value).into()
}

fn candidates(settings: &FeishuSettings) -> Vec<String> {
    let from_env = env("TRADE_LARK_CLI");
    if !from_env.is_empty() {
        return vec![from_env];
    }
    // A path in the settings is the only one that counts: not there means not found, never another lark-cli from elsewhere.
    if !settings.cli_path.is_empty() {
        return vec![settings.cli_path.to_string()];
    }
    program_folders().iter().map(|dir| node::join(dir, "lark-cli")).collect()
}

/// Where people's programs lie. The PATH of an app started from the desktop names none of these.
fn program_folders() -> Vec<String> {
    let home = node::home_dir();
    let places = [".local/bin", "/opt/homebrew/bin", "/usr/local/bin", ".volta/bin", ".npm-global/bin", ".bun/bin", "bin"];
    let mut found: Vec<String> = places.map(|dir| if dir.starts_with('/') { dir.into() } else { node::join(&home, dir) }).into();
    // nvm: every Node version has a bin folder of its own; the newest first.
    let nvm = env("NVM_DIR");
    let nvm = node::join(if nvm.is_empty() { &home } else { &nvm }, if nvm.is_empty() { ".nvm/versions/node" } else { "versions/node" });
    let mut versions = node::read_dir(&nvm).unwrap_or_default();
    versions.sort_by_cached_key(|name| {
        let part = |text: Option<&str>| text.map(js::number::string_to_number).filter(|number| !number.is_nan()).unwrap_or(0.0);
        let mut parts = name.strip_prefix('v').unwrap_or(name).split('.');
        std::cmp::Reverse([0; 3].map(|_| (part(parts.next()) * 1000.0) as i64))
    });
    found.extend(versions.iter().map(|version| node::join(&nvm, &format!("{version}/bin"))));
    found
}

/// Installed through npm, lark-cli is a script with `node` in its first line.
fn is_node_script(file: &str) -> bool {
    let name = file.to_ascii_lowercase();
    if [".js", ".cjs", ".mjs"].iter().any(|end| name.ends_with(end)) {
        return true;
    }
    let mut head = Vec::new();
    let read = std::fs::File::open(file).and_then(|file| file.take(256).read_to_end(&mut head));
    let first_line = head.split(|b| *b == b'\n').next().unwrap_or_default();
    let is_word = |b: &u8| b.is_ascii_alphanumeric() || *b == b'_';
    read.is_ok() && first_line.starts_with(b"#!") && first_line.split(|b| !is_word(b)).any(|word| word == b"node")
}

fn runs(path: &str) -> bool {
    node::is_file(path) && node::is_executable(path)
}

/// The Node that runs a lark-cli installed through npm: the one beside it, or else any on this Mac.
fn find_node(cli: &LarkCli) -> Option<String> {
    let path = env("PATH");
    let beside = [&cli.path, &cli.real].map(|file| node::dirname(file).to_string());
    let folders = beside.into_iter().chain(path.split(':').filter(|dir| dir.starts_with('/')).map(String::from)).chain(program_folders());
    folders.map(|dir| node::join(&dir, "node")).find(|path| runs(path))
}

pub fn find(settings: &FeishuSettings) -> Option<LarkCli> {
    let path = candidates(settings).into_iter().find(|path| runs(path))?;
    let real = std::fs::canonicalize(&path).map_or_else(|_| path.clone(), |real| real.to_string_lossy().into_owned());
    Some(LarkCli { is_script: is_node_script(&real), path, real })
}

// ---- failures ----

/// One of a few kinds and a sentence for the page. What lark-cli wrote itself (paths of this Mac, keys, the group's id) goes
/// neither to the page nor into the database.
#[derive(Clone, Debug, PartialEq)]
pub struct Failure {
    pub kind: &'static str,
    pub message: String,
}

pub const GENERIC: &str = "飞书服务暂时不可用，可稍后重试";

pub fn is_retryable(kind: &str) -> bool {
    matches!(kind, "rate" | "network" | "timeout" | "generic")
}

impl Failure {
    pub fn new(kind: &'static str) -> Failure {
        let message = match kind {
            "config" => "还没有配置飞书：到「设置 › 飞书通知」填写后再发送",
            "cli-missing" => "这台 Mac 上找不到 lark-cli：先安装 lark-cli，或在「设置 › 飞书通知」里填写它的完整路径",
            "cli-start" => "lark-cli 启动失败：检查「设置 › 飞书通知」里的 lark-cli 路径",
            "permission" => {
                "飞书机器人缺少权限：到飞书开发者后台给应用开通「以应用身份发消息」（im:message:send_as_bot），有图片时还要开通 im:resource，发布新版本后再重新发送"
            }
            "credential" => "飞书凭证失效（token 过期或 App Secret 不对）：在终端运行 lark-cli config init 重新配置这个 profile，再重新发送",
            "profile" => "lark-cli 里没有设置中填写的 profile：检查 profile 名，或在终端运行 lark-cli config init",
            "rate" => "飞书限流了：过一两分钟再重新发送",
            "network" => "连不上飞书（网络断开或代理不通）：联网后再重新发送",
            "timeout" => "飞书 45 秒内没有回应，消息可能已经发到群里：请先看一眼群，再决定是否重新发送",
            _ => GENERIC,
        };
        Failure { kind, message: message.into() }
    }

    /// Feishu is not set up, or not rightly.
    pub fn config(settings: &FeishuSettings) -> Failure {
        let mut failure = Failure::new("config");
        if !settings.reason.is_empty() && settings.reason != "还没有配置飞书" {
            failure.message = format!("飞书配置有问题：{}。到「设置 › 飞书通知」改好后再发送", settings.reason);
        }
        failure
    }

    fn of_kind(kind: &'static str, settings: &FeishuSettings) -> Failure {
        if kind != "chat" {
            return Failure::new(kind);
        }
        let group = if settings.chat_name.is_empty() { "目标群".into() } else { settings.chat_name.clone() };
        Failure { kind, message: format!("机器人不在「{group}」里，或群 ID 不对：先把机器人拉进这个群（或在设置里改群 ID），再重新发送") }
    }
}

/// lark-cli writes one JSON object: a good answer to stdout, a bad one to stderr. The last one in the text counts.
pub fn parse_result(output: &JsStr) -> Option<Obj> {
    let output = output.trim();
    let text = output.to_utf8();
    let start = text.rfind("\n{").map(|at| at + 1).or_else(|| text.find('{'))?;
    json::parse(&text[start..].into()).ok()?.as_obj().cloned()
}

pub fn classify(result: Option<&Obj>, raw: &JsStr) -> &'static str {
    let said = |name: &str| result.and_then(|result| result.get(name));
    let error = |name: &str| said("error").and_then(|error| error.get(name));
    let code = error("code").or_none().or_else(|| said("code").or_none()).map_or(0.0, Value::to_number);
    let lower = |value: Field| value.text_or_empty().to_lower();
    let (kind, subtype) = (lower(error("type")), lower(error("subtype")));
    let missing = error("missing_scopes").filter(|scopes| scopes.as_arr().is_some()).map(|scopes| {
        let scopes = scopes.as_arr().unwrap_or_default();
        scopes.iter().map(|scope| if *scope == Value::Null { String::new() } else { scope.to_js_string().to_string() }).collect::<Vec<_>>().join(" ")
    });
    let text = format!("{kind} {subtype} {} {} {} {}", missing.unwrap_or_default(), error("message").text_or_empty(), error("hint").text_or_empty(), raw.head(4000));
    let text = JsStr::from(text).to_lower();
    let text = text.to_utf8();
    let has = |pattern: &regress::Regex| pattern.find(&text).is_some();
    let coded = |codes: &[f64]| codes.contains(&code);
    let typed = |names: &[&str]| names.iter().any(|name| kind == **name);
    if coded(&[99991672.0, 99991679.0, 99991676.0])
        || subtype == *"missing_scope"
        || typed(&["permission"])
        || has(regex!(r"missing[_ ]scopes?|permission denied|no permission|access denied|scope|权限"))
    {
        return "permission";
    }
    if coded(&[230002.0, 230006.0, 230001.0, 232010.0, 232011.0])
        || has(regex!(r"not in (the )?chat|bot is not in|out of the chat|chat (is )?not (found|exist)|invalid chat|不在群|群不存在"))
    {
        return "chat";
    }
    if has(regex!("profile")) && has(regex!(r"not found|unknown|no such|does not exist|not exist|不存在")) {
        return "profile";
    }
    if coded(&[99991661.0, 99991663.0, 99991664.0, 99991665.0, 99991668.0, 10014.0, 10003.0])
        || typed(&["authentication", "authorization"])
        || has(regex!(r"access[_ ]token|tenant[_ ]token|token (is )?(invalid|expired)|credential|app[_ ]?secret|unauthori[sz]ed|invalid app|authentication"))
    {
        return "credential";
    }
    if coded(&[99991400.0, 11232.0, 429.0]) || typed(&["rate_limit"]) || has(regex!(r"rate(?:(?=[\u0000-\uffff]).)?limit|too many requests|frequency|频率|限流")) {
        return "rate";
    }
    if typed(&["network"])
        || has(regex!(
            r"enotfound|econnrefused|econnreset|etimedout|eai_again|enetunreach|ehostunreach|network|no such host|dial tcp|connection (refused|reset)|i\/o timeout|tls handshake|proxyconnect"
        ))
    {
        return "network";
    }
    "generic"
}

// ---- running it ----

/// The variables lark-cli gets: those it has a use for. The token, port and data folder of this server are not for a program
/// of somebody else.
fn environment(node: Option<&str>) -> Vec<(String, String)> {
    const KEPT: &[&str] = &[
        "HOME", "PATH", "LANG", "LC_ALL", "LC_CTYPE", "TMPDIR", "USER", "LOGNAME", "SHELL", "TZ", "HTTPS_PROXY", "HTTP_PROXY", "NO_PROXY",
        "ALL_PROXY", "https_proxy", "http_proxy", "no_proxy", "all_proxy", "SSL_CERT_FILE", "SSL_CERT_DIR", "NODE_EXTRA_CA_CERTS", "VOLTA_HOME", "NVM_DIR",
    ];
    let is_kept = |name: &str| KEPT.contains(&name) || name.starts_with("LARK_") || name.starts_with("LARKSUITE_");
    let all = std::env::vars_os().filter_map(|(name, value)| Some((name.into_string().ok()?, value.to_string_lossy().into_owned())));
    let mut kept: Vec<(String, String)> = all.filter(|(name, _)| is_kept(name) && name != "PATH").collect();
    let path = Some(env("PATH")).filter(|path| !path.is_empty()).unwrap_or_else(|| "/usr/bin:/bin:/usr/sbin:/sbin".into());
    kept.push(("PATH".into(), node.map_or(path.clone(), |node| format!("{}:{path}", node::dirname(node)))));
    kept.extend(["LARKSUITE_CLI_NO_UPDATE_NOTIFIER", "LARKSUITE_CLI_NO_SKILLS_NOTIFIER"].map(|name| (name.into(), "1".into())));
    kept
}

/// Runs lark-cli as the bot of the settings and gives the `data` of its answer.
pub fn run(settings: &FeishuSettings, args: &[&str], folder: &str) -> Result<Obj, Failure> {
    if !settings.configured {
        return Err(Failure::config(settings));
    }
    let cli = find(settings).ok_or_else(|| Failure::new("cli-missing"))?;
    let node = if cli.is_script { Some(find_node(&cli).ok_or_else(|| Failure::new("cli-start"))?) } else { None };
    let mut command = node::command(node.as_ref().unwrap_or(&cli.path));
    if node.is_some() {
        command.arg(&cli.real);
    }
    command.args(["--profile", &settings.profile]).args(args).args(["--as", "bot"]).current_dir(folder);
    command.env_clear().envs(environment(node.as_deref())).stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped());
    // Installed through npm, lark-cli is a script that starts the real program. In a session of their own both end together:
    // with only the script gone, the other would still send the message.
    // Safe: setsid may be called between fork and exec.
    unsafe {
        command.pre_exec(|| {
            libc::setsid();
            Ok(())
        });
    }
    let started = Instant::now();
    let child = command.spawn().map_err(|_| Failure::new("cli-start"))?;
    let (stdout, stderr, status) = collect(child, started + *TIMEOUT).ok_or_else(|| Failure::new("timeout"))?;
    let result = parse_result(&stdout);
    let good = |result: &Obj| result.get("ok").truthy();
    if let Some(result) = result.as_ref().filter(|result| status == Some(0) && good(result)) {
        return Ok(result.get("data").and_then(Value::as_obj).cloned().unwrap_or_default());
    }
    let refused = result.clone().filter(|result| result.get("ok") == Some(&Value::Bool(false)));
    let failure = refused.or_else(|| parse_result(&stderr)).or(result);
    let mut raw = stderr;
    raw.push_str("\n");
    if failure.is_none() {
        raw.push(&stdout);
    }
    Err(Failure::of_kind(classify(failure.as_ref(), &raw), settings))
}

/// What the program writes until it has ended and nobody it started writes any more, and its exit code. Nothing when that takes
/// too long; then all of them are ended.
pub fn collect(mut child: Child, until: Instant) -> Option<(JsStr, JsStr, Option<i32>)> {
    let (send, receive) = channel();
    let streams: [Box<dyn Read + Send>; 2] = [Box::new(child.stdout.take()?), Box::new(child.stderr.take()?)];
    for (index, mut stream) in streams.into_iter().enumerate() {
        let send = send.clone();
        std::thread::spawn(move || {
            let mut kept = Vec::new();
            let mut chunk = [0; 16 * 1024];
            while let Ok(length @ 1..) = stream.read(&mut chunk) {
                let room = OUTPUT_LIMIT - kept.len();
                kept.extend_from_slice(&chunk[..length.min(room)]);
            }
            let _ = send.send((index, kept));
        });
    }
    let mut texts = [JsStr::new(), JsStr::new()];
    for _ in 0..2 {
        match receive.recv_timeout(until.saturating_duration_since(Instant::now())) {
            Ok((index, bytes)) => texts[index] = JsStr::from_utf8_lossy(&bytes),
            Err(RecvTimeoutError::Timeout | RecvTimeoutError::Disconnected) => {
                end_group(child);
                return None;
            }
        }
    }
    let [stdout, stderr] = texts;
    let status = node::wait_until(&mut child, until);
    match status {
        Some(status) => Some((stdout, stderr, status.code().filter(|_| status.signal().is_none()))),
        None => {
            end_group(child);
            None
        }
    }
}

fn end_group(mut child: Child) {
    // Safe: a signal to the group this child leads, which is not collected yet, so the number is still its own.
    unsafe { libc::kill(-(child.id() as i32), libc::SIGKILL) };
    let _ = child.kill();
    let _ = child.wait();
}
