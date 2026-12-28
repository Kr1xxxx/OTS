//! DHL and FedEx lookups for the logistics page, and the mapping of what a carrier says onto the six statuses the page knows
//! (carrier-tracking.js).
use crate::app_settings::AppSettings;
use crate::error::{Error, Result};
use crate::js::{JsStr, Maybe, Obj, Value, date, json, number, uri};
use crate::outbound::{Failure, Options, request_json, request_text};
use crate::storage::SharedStorage;
use crate::{node, obj, regex, text};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::sync::{Mutex, PoisonError};
use std::time::Duration;

fn env(name: &str) -> String {
    std::env::var_os(name).map(|value| value.to_string_lossy().into_owned()).unwrap_or_default()
}

/// A test may point a carrier at a stand-in on this Mac, never anywhere else.
fn loopback_override(name: &str) -> Option<String> {
    let set = env(name);
    let text = crate::js::js_trim(&set).trim_end_matches('/');
    regex!(r"^https?:\/\/127\.0\.0\.1(?::\d+)?(\/|$)").find(text).map(|_| text.to_string())
}

pub fn clean_tracking(value: &JsStr) -> String {
    let text = value.trim().to_upper();
    let text = regex!(r"^(?:UPS|FEDEX|FED\s*EX|DHL)\s*[:：#-]?\s*", "i").replace(&text.to_utf8(), "");
    text.chars().filter(|c| c.is_ascii_uppercase() || c.is_ascii_digit()).collect()
}

pub fn detect_carrier(clean: &str) -> &'static str {
    let is = |pattern: &regress::Regex| pattern.find(clean).is_some();
    if is(regex!(r"^1Z[A-Z0-9]{16}$|^T\d{10}$|^\d{9}$")) {
        "UPS"
    } else if is(regex!(r"^\d{12}$")) {
        "FedEx"
    } else {
        "DHL"
    }
}

/// An order knows six statuses: 未发货, 已发货, 运输中, 派送中, 已签收, 异常. What is not recognised gives an empty one, and the page
/// leaves the order as it is. The same rules as normalizeTrackingStatus in the page.
pub fn standard_status(text: &JsStr) -> &'static str {
    let text = text.to_lower();
    let text = text.to_utf8();
    let has = |pattern: &regress::Regex| pattern.find(&text).is_some();
    // "Not delivered" and "delivery attempted" contain "delivered" and "delivery" as well: these first.
    if has(regex!(r"not\s+(?:yet\s+|been\s+)?delivered|undeliver|delivery\s+(?:attempt|failed|exception)|attempted\s+delivery|未签收|派送失败")) {
        return "异常";
    }
    if has(regex!(r"派送中|正在派送|out for delivery|vehicle for delivery|with delivery courier|ready for pickup|available for pickup|hold(?:ing)? at (?:fedex )?location|held at (?:fedex )?location")) {
        return "派送中";
    }
    if has(regex!(r"异常|失败|退回|滞留|扣件|exception|failed|expired|returned|on hold|held|clearance delay|customs delay|cancel")) {
        return "异常";
    }
    // Only a final event may complete an order. Forecasts say "delivered" too.
    let delivered = regex!(r"^(?:(?:包裹|快件|邮件|收件人|客户)\s*)?(?:已签收|签收成功)|^(?:(?:the |your )?(?:shipment|package|parcel|item) (?:has been |was |is )?)?(?:successfully )?delivered\b");
    if delivered.find(crate::js::js_trim(&text)).is_some() {
        return "已签收";
    }
    if has(regex!(r"运输中|转运中|在途中|in transit|transit|arrived|departed|processed|at local|at destination")) {
        return "运输中";
    }
    if has(regex!(r"已发货|已揽收|信息已收到|shipment information received|info received|label created|picked up|pre-transit")) {
        return "已发货";
    }
    ""
}

type Field<'a> = Option<&'a Value>;

/// `[a, b].filter(Boolean).join(separator)`
fn joined(parts: &[Field], separator: &str) -> JsStr {
    let mut text = JsStr::new();
    for (index, part) in parts.iter().filter_map(Maybe::or_none).enumerate() {
        text.push_str(if index > 0 { separator } else { "" });
        text.push(&part.to_js_string());
    }
    text
}

/// `a || b || c`, nothing when none counts.
fn first_of<'a>(parts: &[Field<'a>]) -> Field<'a> {
    parts.iter().find_map(Maybe::or_none)
}

fn field<'a>(value: Field<'a>, path: &[&str]) -> Field<'a> {
    path.iter().fold(value, |value, name| value?.get(name))
}

pub fn status_from_dhl(shipment: Field) -> &'static str {
    let status = |name: &str| field(shipment, &["status", name]);
    let from_text = standard_status(&joined(&[status("description"), status("status")], " "));
    // What the words say counts when they say that it did not arrive; the code may still be "transit".
    if from_text == "异常" {
        return from_text;
    }
    match status("statusCode").text_or_empty().to_lower().as_str() {
        Some("failure") => "异常",
        Some("delivered") => "已签收",
        Some("transit") if from_text == "派送中" => from_text,
        Some("transit") => "运输中",
        Some("pre-transit") => "已发货",
        _ => from_text,
    }
}

fn fedex_code(code: &JsStr) -> Option<&'static str> {
    Some(match code.as_str()? {
        "OC" | "PU" | "PX" => "已发货",
        "IT" | "AR" | "DP" | "IN" | "AF" | "CC" | "CP" | "EA" | "ED" | "EO" | "EP" | "FD" | "LO" | "OF" | "PF" | "PL" | "PM" | "SF" | "TR" => "运输中",
        "OD" | "HL" | "HP" => "派送中",
        "DL" => "已签收",
        "DE" | "SE" | "CA" | "RS" | "DY" | "CD" => "异常",
        _ => return None,
    })
}

pub fn status_from_fedex(track: Field) -> &'static str {
    let detail = |name: &str| field(track, &["latestStatusDetail", name]);
    let from_text = standard_status(&joined(&[detail("statusByLocale"), detail("description")], " "));
    if from_text == "异常" {
        return from_text;
    }
    let code = |value: Field| fedex_code(&value.text_or_empty().to_upper());
    code(first_of(&[detail("code"), detail("derivedCode")])).or_else(|| code(detail("derivedCode"))).unwrap_or(from_text)
}

/// `2026-12-28 09:05` in the time of this Mac; what is no date stays as it is, cut to that length.
fn api_time(value: Field) -> JsStr {
    let Some(value) = value.or_none() else { return JsStr::new() };
    let at = match value {
        // The most a date holds in JavaScript.
        Value::Num(ms) => Some(*ms as i64).filter(|ms| ms.abs() <= 8_640_000_000_000_000),
        other => date::parse(&other.to_js_string().to_utf8()),
    };
    match at.map(date::local_fields) {
        Some(at) => format!("{}-{:02}-{:02} {:02}:{:02}", at.year, at.month, at.day, at.hour, at.minute).into(),
        None => value.to_js_string().head(16),
    }
}

/// One line of the history. An empty title gets the general one.
fn event(time: Field, title: Field, location: Value, description: Field) -> Obj {
    let or_empty = |value: Field| value.or_none().cloned().unwrap_or_else(|| "".into());
    obj! {
        "time" => api_time(time),
        "title" => title.or_none().cloned().unwrap_or_else(|| "物流更新".into()),
        "location" => if location.truthy() { location } else { "".into() },
        "description" => or_empty(description),
    }
}

pub fn dhl_events(shipment: Field) -> Vec<Value> {
    let events = field(shipment, &["events"]).items().iter().map(|item| {
        let place = |name: &str| field(Some(item), &["location", "address", name]);
        let location = first_of(&[place("addressLocality"), place("countryCode")]).cloned();
        event(item.get("timestamp"), first_of(&[item.get("description"), item.get("status")]), location.into(), item.get("statusCode")).into()
    });
    events.collect()
}

fn fedex_location(place: Field) -> Value {
    let part = |name: &str| field(place, &[name]);
    joined(&[part("city"), part("stateOrProvinceCode"), first_of(&[part("countryName"), part("countryCode")])], ", ").into()
}

fn fedex_date_label(kind: Field) -> JsStr {
    let kind = kind.text_or_empty();
    let kind = kind.to_utf8();
    match &*kind {
        "ACTUAL_DELIVERY" => "实际签收时间".into(),
        "ACTUAL_PICKUP" => "实际揽收时间".into(),
        "SHIP" => "发货时间".into(),
        "ESTIMATED_DELIVERY" => "预计签收时间".into(),
        "COMMITMENT" => "承诺送达时间".into(),
        "" => "FedEx 时间节点".into(),
        other => {
            let words = JsStr::from(other.replace('_', " ")).to_lower();
            regex!(r"(^|\s)\w").replace_all_with(&words.to_utf8(), |found| words.to_utf8()[found.range()].to_uppercase()).into()
        }
    }
}

pub fn fedex_events(track: Field) -> Vec<Value> {
    let part = |path: &[&str]| field(track, path);
    let dates = part(&["dateAndTimes"]).items();
    let mut events = Vec::new();
    if let Some(latest) = part(&["latestStatusDetail"]).or_none() {
        let newest: Value = "FedEx 最新状态".into();
        let title = first_of(&[latest.get("statusByLocale"), latest.get("description"), part(&["derivedStatus"]), Some(&newest)]);
        events.push(event(dates.first().and_then(|date| date.get("dateTime")), title, fedex_location(latest.get("scanLocation")), latest.get("code")));
    }
    for scan in part(&["scanEvents"]).items() {
        let title = first_of(&[scan.get("eventDescription"), scan.get("derivedStatus"), scan.get("eventType")]);
        events.push(event(scan.get("date"), title, fedex_location(scan.get("scanLocation")), scan.get("exceptionDescription")));
    }
    for item in dates {
        events.push(event(item.get("dateTime"), Some(&fedex_date_label(item.get("type")).into()), "".into(), item.get("description")));
    }
    let mut seen = std::collections::HashSet::new();
    // Joined as in Node, so that a `|` inside one of them counts there and here alike.
    let key = |event: &Obj| {
        let mut key = JsStr::default();
        for name in ["time", "title", "location"] {
            key.push(&event.get(name).text_or_empty());
            key.push_str("|");
        }
        key
    };
    events.retain(|event| seen.insert(key(event)));
    events.into_iter().map(Value::Obj).collect()
}

/// Why a lookup failed: a word the page acts on (rate_limited, not_found, timeout, auth, server, network, error), and a
/// sentence without the carrier's raw answer in it.
#[derive(Clone, Debug, PartialEq)]
pub struct Trouble {
    pub code: String,
    pub message: JsStr,
    pub retry_after: Option<f64>,
}

impl From<Error> for Trouble {
    fn from(error: Error) -> Trouble {
        Trouble { code: if error.code.is_empty() { "error".into() } else { error.code }, message: error.message, retry_after: None }
    }
}

fn not_found(carrier: &str) -> Trouble {
    Trouble { code: "not_found".into(), message: format!("{carrier} 查不到这个单号（刚发出的包裹可能要几小时后才有记录）").into(), retry_after: None }
}

pub fn trouble(carrier: &str, failure: &Failure) -> Trouble {
    let text = failure.message.to_utf8();
    let retry_after = failure.retry_after.filter(|seconds| *seconds > 0.0);
    let named = || regex!(r"HTTP (\d{3})").find(&text).and_then(|found| found.group(1)).and_then(|digits| text[digits].parse().ok());
    let status = failure.status.or_else(named).unwrap_or(0);
    let has = |pattern: &regress::Regex| pattern.find(&text).is_some();
    let (code, message): (&str, JsStr) = if status == 404 {
        return Trouble { retry_after, ..not_found(carrier) };
    } else if status == 429 {
        let wait = retry_after.map(|seconds| number::number_to_string((seconds / 60.0).ceil().max(1.0)));
        ("rate_limited", format!("{carrier} 调用次数超限{}", wait.map_or("，请稍后再试".into(), |minutes| format!("，约 {minutes} 分钟后再试"))).into())
    } else if status == 401 || status == 403 {
        let message = if carrier == "DHL" {
            "DHL API 未授权当前资源，请在 DHL Developer 后台确认已开通 Shipment Tracking - Unified。"
        } else {
            "FedEx API 未授权，请在设置里检查 API Key 和 Secret。"
        };
        ("auth", message.into())
    } else if failure.timeout || has(regex!("timeout|ETIMEDOUT", "i")) {
        ("timeout", text!(carrier, " 查询超时，请稍后再试"))
    } else if status >= 500 {
        ("server", format!("{carrier} 服务暂时不可用（HTTP {status}），请稍后再试").into())
    } else if status > 0 {
        ("error", format!("{carrier} 查询失败（HTTP {status}）").into())
    } else if has(regex!("ENOTFOUND|ECONNREFUSED|ECONNRESET|EAI_AGAIN|ENETUNREACH|socket hang up", "i")) {
        ("network", text!(carrier, " 连不上，请检查网络"))
    } else {
        let plain = JsStr::from(regex!(r"\s*[{[][\s\S]*$").replace(&text, "")).head(80);
        // The cut at 80 may leave half an emoji.
        ("error", text!(carrier, " 查询失败：", if plain.is_empty() { "未知错误".into() } else { plain }))
    };
    Trouble { code: code.into(), message, retry_after }
}

struct Token {
    text: JsStr,
    expires_at: f64,
}

pub struct Carriers {
    storage: SharedStorage,
    dhl_endpoint: String,
    fedex_host: Option<String>,
    /// FedEx's access tokens by what they were asked with. Asking again for every number would double the requests.
    tokens: Mutex<HashMap<String, Token>>,
}

struct FedexKeys {
    id: String,
    secret: String,
}

fn is_on(settings: &Obj, name: &str) -> bool {
    settings.get(name).and_then(Value::as_str).is_some_and(|text| *text == *"是")
}

impl Carriers {
    pub fn from_env(storage: SharedStorage) -> Carriers {
        Carriers {
            storage,
            dhl_endpoint: loopback_override("OTS_DHL_TRACKING_ENDPOINT").unwrap_or_else(|| "https://api-eu.dhl.com/track/shipments".into()),
            fedex_host: loopback_override("OTS_FEDEX_API_HOST"),
            tokens: Mutex::default(),
        }
    }

    // The settings are read and written in between two requests to a carrier, never while one is waited for.

    fn settings(&self) -> Obj {
        AppSettings::new(&self.storage.lock().paths).tracking()
    }

    /// Notes the last answer of a carrier for the settings page. Gives the moment.
    fn note(&self, carrier: &str, message: &JsStr) -> Result<()> {
        let at = date::now_iso();
        let (checked, status) = if carrier == "FedEx" { ("lastFedexCheckedAt", "lastFedexStatus") } else { ("lastDhlCheckedAt", "lastDhlStatus") };
        AppSettings::new(&self.storage.lock().paths).write_tracking(&obj! { "lastCheckedAt" => &at, "lastStatus" => message, checked => &at, status => message })?;
        Ok(())
    }

    fn fail<T>(&self, carrier: &str, trouble: Trouble) -> std::result::Result<T, Trouble> {
        self.note(carrier, &trouble.message)?;
        Err(trouble)
    }

    fn dhl_key(settings: &Obj) -> String {
        let set = env("DHL_API_KEY");
        if set.is_empty() { settings.get("dhlApiKey").text_or_empty().to_string() } else { set }
    }

    fn fedex_host(&self, settings: &Obj) -> String {
        let live = settings.get("fedexEnv") == Some(&"prod".into());
        self.fedex_host.clone().unwrap_or_else(|| if live { "https://apis.fedex.com".into() } else { "https://apis-sandbox.fedex.com".into() })
    }

    fn fedex_keys(settings: &Obj) -> Option<FedexKeys> {
        let key = |variable: &str, name: &str| {
            let set = env(variable);
            let key = if set.is_empty() { settings.get(name).text_or_empty().to_string() } else { set };
            crate::js::js_trim(&key).to_string()
        };
        let keys = FedexKeys { id: key("FEDEX_CLIENT_ID", "fedexApiKey"), secret: key("FEDEX_CLIENT_SECRET", "fedexApiSecret") };
        (!keys.id.is_empty() && !keys.secret.is_empty()).then_some(keys)
    }

    // ---- the test button of the settings page ----

    pub fn check_dhl(&self) -> Obj {
        let settings = self.settings();
        let off = |message: &str| obj! { "ok" => false, "disabled" => true, "label" => "DHL", "message" => message };
        if !is_on(&settings, "dhlApiEnabled") {
            return off("DHL API 未开启");
        }
        let key = Self::dhl_key(&settings);
        if key.is_empty() {
            return off("DHL API Key 未保存");
        }
        let checked_at = date::now_iso();
        let result = |ok: bool, message: JsStr| obj! { "ok" => ok, "label" => "DHL", "checkedAt" => checked_at, "message" => message };
        let headers = vec![("DHL-API-Key", key), ("Accept", "application/json".into())];
        let asked = request_json(&format!("{}?trackingNumber=0000000000", self.dhl_endpoint), &Options { headers, timeout: Duration::from_secs(12), ..Options::default() });
        match asked.map(|answer| answer.status) {
            Ok(401 | 403) => result(false, "DHL API 未授权".into()),
            // The number is not one: "not found" shows that the key works. Too many requests and a broken service do not.
            Ok(429) => result(false, "DHL API 调用次数超限，请稍后再试".into()),
            Ok(status) if status >= 500 => result(false, format!("DHL 服务暂时不可用（HTTP {status}）").into()),
            Ok(_) => result(true, "DHL API 可连接".into()),
            Err(failure) => result(false, format!("DHL 检测失败：{}", failure.or_unknown()).into()),
        }
    }

    pub fn check_fedex(&self) -> Obj {
        let settings = self.settings();
        let off = |message: &str| obj! { "ok" => false, "disabled" => true, "label" => "FedEx", "message" => message };
        if !is_on(&settings, "fedexApiEnabled") {
            return off("FedEx API 未开启");
        }
        let Some(keys) = Self::fedex_keys(&settings) else { return off("FedEx API Key 或 Secret 未保存") };
        let checked_at = date::now_iso();
        let result = |ok: bool, message: JsStr| obj! { "ok" => ok, "label" => "FedEx", "checkedAt" => checked_at, "message" => message };
        match self.fedex_token(&settings, &keys) {
            Ok(Some(_)) => result(true, "FedEx API 可连接".into()),
            Ok(None) => result(false, "FedEx 未返回授权 Token".into()),
            Err(failure) => result(false, format!("FedEx 授权失败：{}", failure.or_unknown()).into()),
        }
    }

    // ---- lookups ----

    pub fn track_dhl(&self, number: &str) -> std::result::Result<Obj, Trouble> {
        let settings = self.settings();
        let key = Self::dhl_key(&settings);
        if !is_on(&settings, "dhlApiEnabled") || key.is_empty() {
            return Ok(obj! { "ok" => false, "status" => "待 API 查询", "message" => "DHL API 未开启或未保存 Key。" });
        }
        let url = format!("{}?trackingNumber={}", self.dhl_endpoint, uri::encode_component(number));
        let headers = vec![("DHL-API-Key", key), ("Accept", "application/json".into())];
        let text = match request_text(&url, &Options { headers, ..Options::default() }) {
            Ok(text) => text,
            Err(failure) => return self.fail("DHL", trouble("DHL", &failure)),
        };
        let data = parse_answer(&text, "shipments")?;
        let shipment = data.get("shipments").items().first().filter(|shipment| shipment.truthy());
        if shipment.is_none() {
            return Err(not_found("DHL"));
        }
        let part = |name: &str| field(shipment, &["status", name]);
        let raw = first_of(&[part("description"), part("status"), part("statusCode")]).text_or_empty().trim();
        let updated_at = part("timestamp").or_none().cloned();
        self.synced("DHL", status_from_dhl(shipment), raw, updated_at, dhl_events(shipment))
    }

    pub fn track_fedex(&self, number: &str) -> std::result::Result<Obj, Trouble> {
        let settings = self.settings();
        let waiting = |message: &str| obj! { "ok" => false, "status" => "待 API 查询", "message" => message };
        if !is_on(&settings, "fedexApiEnabled") {
            return Ok(waiting("FedEx API 未开启。"));
        }
        let token = match Self::fedex_keys(&settings).map_or(Ok(None), |keys| self.fedex_token(&settings, &keys)) {
            Ok(Some(token)) => token,
            Ok(None) => return Ok(waiting("FedEx API Key 或 Secret 未保存。")),
            Err(failure) => {
                let mut trouble = trouble("FedEx", &failure);
                if trouble.code == "auth" {
                    trouble.message = "FedEx 授权失败：请检查 API Key 和 Secret".into();
                } else if trouble.code == "error" {
                    let message = trouble.message.to_utf8().into_owned();
                    trouble.message = format!("FedEx 授权失败：{}", message.strip_prefix("FedEx ").unwrap_or(&message)).into();
                }
                return self.fail("FedEx", trouble);
            }
        };
        let info = obj! { "trackingNumberInfo" => obj! { "trackingNumber" => number } };
        let body = json::stringify_obj(&obj! { "trackingInfo" => vec![info.into()], "includeDetailedScans" => true });
        let headers = vec![("Authorization", format!("Bearer {token}")), ("Content-Type", "application/json".into()), ("Accept", "application/json".into())];
        let url = format!("{}/track/v1/trackingnumbers", self.fedex_host(&settings));
        let text = match request_text(&url, &Options { method: "POST", headers, body: Some(body.as_bytes()), ..Options::default() }) {
            Ok(text) => text,
            Err(failure) => {
                let trouble = trouble("FedEx", &failure);
                // FedEx took the token back early: ask for a new one next time.
                if trouble.code == "auth" {
                    self.tokens.lock().unwrap_or_else(PoisonError::into_inner).clear();
                }
                return self.fail("FedEx", trouble);
            }
        };
        let data = parse_answer(&text, "output")?;
        let results = field(Some(&data), &["output", "completeTrackResults"]).items().first().and_then(|result| result.get("trackResults"));
        let track = results.items().first().filter(|track| track.truthy());
        let part = |name: &str| field(track, &["latestStatusDetail", name]);
        // An unknown number gets a 200 as well, with the reason inside. That is no "shipped".
        if track.is_none_or(|track| track.get("error").truthy() && !track.get("latestStatusDetail").truthy()) {
            return self.fail("FedEx", not_found("FedEx"));
        }
        let raw = first_of(&[part("statusByLocale"), part("description"), part("code")]).text_or_empty().trim();
        let updated_at = field(track, &["dateAndTimes"]).items().first().and_then(|date| date.get("dateTime")).or_none().cloned();
        self.synced("FedEx", status_from_fedex(track), raw, updated_at, fedex_events(track))
    }

    fn synced(&self, carrier: &str, status: &str, raw: JsStr, updated_at: Option<Value>, events: Vec<Value>) -> std::result::Result<Obj, Trouble> {
        let shown = match (status, raw.is_empty()) {
            ("", true) => "状态未识别（无描述）".into(),
            ("", false) => format!("状态未识别（{raw}）"),
            _ => status.into(),
        };
        self.note(carrier, &format!("{carrier} API 已同步：{shown}").into())?;
        Ok(obj! {
            "ok" => true,
            "status" => status,
            "rawStatus" => raw,
            "updatedAt" => updated_at.unwrap_or_else(|| date::now_iso().into()),
            "events" => events,
            "rawCarrier" => carrier,
            "source" => format!("{carrier} API"),
        })
    }

    /// The access token, from memory until a minute before it ends. Nothing when FedEx gives none.
    fn fedex_token(&self, settings: &Obj, keys: &FedexKeys) -> std::result::Result<Option<JsStr>, Failure> {
        let host = self.fedex_host(settings);
        let asked_with = node::hex(&Sha256::digest(format!("{host}\n{}\n{}", keys.id, keys.secret)));
        let tokens = || self.tokens.lock().unwrap_or_else(PoisonError::into_inner);
        if let Some(token) = tokens().get(&asked_with).filter(|token| token.expires_at > date::now_ms() as f64) {
            return Ok(Some(token.text.clone()));
        }
        let mut form = url::form_urlencoded::Serializer::new(String::new());
        form.append_pair("grant_type", "client_credentials").append_pair("client_id", &keys.id).append_pair("client_secret", &keys.secret);
        let form = form.finish();
        let headers = vec![("Content-Type", "application/x-www-form-urlencoded".into())];
        let text = request_text(&format!("{host}/oauth/token"), &Options { method: "POST", headers, body: Some(form.as_bytes()), ..Options::default() })?;
        let data = parse_answer(&text, "access_token").map_err(|error| Failure::new(error.message))?;
        let Some(token) = data.get("access_token").or_none().map(Value::to_js_string) else { return Ok(None) };
        let lasts = data.get("expires_in").number();
        if lasts.is_finite() && lasts > 120.0 {
            tokens().insert(asked_with, Token { text: token.clone(), expires_at: date::now_ms() as f64 + (lasts - 60.0) * 1000.0 });
        }
        Ok(Some(token))
    }
}

fn parse_answer(text: &[u8], reads: &str) -> Result<Value> {
    let data = json::parse(&JsStr::from_utf8_lossy(text))?;
    if data == Value::Null {
        return Err(Error::new(format!("Cannot read properties of null (reading '{reads}')")));
    }
    Ok(data)
}
