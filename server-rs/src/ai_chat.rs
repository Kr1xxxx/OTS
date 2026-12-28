//! Calls to the AI provider for paste recognition: builds the chat request for the endpoint in the settings, records what
//! each call cost, and turns failures into text the page can show (ai-chat.js).
use crate::ai_usage::{AiUsage, Call};
use crate::app_settings::AppSettings;
use crate::js::{JsStr, Maybe, Obj, Value, date, json};
use crate::outbound::{Options, request_json};
use crate::store_fields::Field;
use crate::storage::SharedStorage;
use crate::{obj, regex};
use std::time::{Duration, Instant};
use url::Url;

const MAX_MESSAGES: usize = 64;
const MAX_CHARACTERS: usize = 200_000;

pub fn endpoint(base_url: &JsStr) -> JsStr {
    let clean = base_url.trim();
    let clean = clean.to_utf8();
    let clean = clean.trim_end_matches('/');
    if clean.is_empty() || clean.ends_with("/chat/completions") { clean.into() } else { format!("{clean}/chat/completions").into() }
}

/// The messages as the provider gets them, or why they are not sent at all.
pub fn bounded(messages: Field) -> Result<Vec<Value>, &'static str> {
    let messages = messages.and_then(Value::as_arr).unwrap_or_default();
    if messages.len() > MAX_MESSAGES {
        return Err("一次发给 AI 的消息太多。");
    }
    let bound = |message: &Value| {
        let role = message.get("role").or_none().map_or_else(|| "user".into(), Value::to_js_string);
        let content = message.get("content").text_or_empty();
        if content.len16() > MAX_CHARACTERS {
            return Err("粘贴内容太长：AI 一次最多读 20 万字，请只粘贴和这笔订单有关的部分。");
        }
        let mut message = message.as_obj().cloned().unwrap_or_default();
        message.set("role", role);
        message.set("content", content);
        Ok(message.into())
    };
    messages.iter().map(bound).collect()
}

/// The body of the request. Recognition needs only the fields: thinking would slow it down and use up the room for the answer,
/// so it is switched off wherever the provider lets us.
pub fn request_body(settings: &Obj, host: &str, messages: Vec<Value>, temperature: Field, test_only: bool) -> String {
    let is = |name: &str, text: &str| settings.get(name).and_then(Value::as_str).is_some_and(|value| *value == *text);
    let mut body = obj! { "model" => settings.get("model").cloned(), "messages" => messages };
    if is("provider", "zhipu") || host == "api.deepseek.com" {
        body.set("thinking", obj! { "type" => "disabled" });
    }
    if host == "openrouter.ai" && is("model", "deepseek/deepseek-v4.1-flash") {
        body.set("reasoning", obj! { "enabled" => false });
    }
    // DeepSeek's own API can be held to JSON. A test of the connection does not need it.
    if !test_only && host == "api.deepseek.com" {
        body.set("response_format", obj! { "type" => "json_object" });
    }
    // One line of an order takes some 50 tokens: with too few of them a long order comes back cut off and is lost.
    body.set("max_tokens", if test_only { 256 } else { 4096 });
    body.set("temperature", Some(temperature.number()).filter(|number| number.is_finite()).unwrap_or(0.0));
    json::stringify_obj(&body)
}

/// Recognition, or the test of the settings page (`testOnly`). The storage is locked before and after the call, never during it.
pub fn chat(storage: &SharedStorage, body: &Obj) -> Obj {
    let refuse = |message: &str| obj! { "ok" => false, "message" => message };
    let (settings, key) = {
        let storage = storage.lock();
        let settings = AppSettings::new(&storage.paths);
        (settings.ai(), settings.ai_key())
    };
    let [base_url, model] = ["baseUrl", "model"].map(|name| settings.get(name).text_or_empty());
    if settings.get("enabled") != Some(&"是".into()) {
        return refuse("AI 识别没有开启");
    }
    if key.is_empty() {
        return refuse("AI API Key 未保存。");
    }
    if base_url.is_empty() || model.is_empty() {
        return refuse("AI Base URL 或模型名称未设置。");
    }
    // Checked here, so that what is too long costs no call and leaves no failed one in the ledger.
    let messages = match bounded(body.get("messages")) {
        Ok(messages) => messages,
        Err(message) => return obj! { "ok" => false, "status" => 413, "message" => message },
    };
    let test_only = body.get("testOnly").truthy();
    let started = Instant::now();
    let answer = match Url::parse(&base_url.to_utf8()) {
        Err(_) => Err("Invalid URL".into()),
        Ok(url) => {
            let request = request_body(&settings, url.host_str().unwrap_or_default(), messages, body.get("temperature"), test_only);
            let headers = vec![("Content-Type", "application/json".into()), ("Authorization", format!("Bearer {key}"))];
            let timeout = Duration::from_secs(if test_only { 20 } else { 45 });
            let options = Options { method: "POST", headers, body: Some(request.as_bytes()), timeout, ..Options::default() };
            request_json(&endpoint(&base_url).to_utf8(), &options).map_err(|failure| failure.or_unknown())
        }
    };
    let data = answer.as_ref().ok().map(|answer| &answer.data);
    let part = |name: &str| data.and_then(|data| data.get(name));
    // Some providers number them in an object.
    let first = |list: Field| list.and_then(|list| list.as_arr().map_or_else(|| list.get("0"), <[Value]>::first)).cloned();
    let choice = first(part("choices"));
    let choice = choice.as_ref();
    let written = |text: Field| text.and_then(Value::as_str).is_some_and(|text| !text.trim().is_empty());
    let has_reply = written(choice.and_then(|choice| choice.get("message")?.get("content"))) || written(choice.and_then(|choice| choice.get("text")));
    let status = answer.as_ref().map_or(0, |answer| answer.status);
    let status_ok = (200..300).contains(&status);
    let provider_error = part("error").or_none().cloned().or_else(|| first(part("errors"))).filter(Value::truthy);
    let success = status_ok && provider_error.is_none() && has_reply;

    let recorded = {
        let storage = storage.lock();
        let purpose = body.get("purpose").and_then(Value::as_str).map(|purpose| purpose.to_string()).unwrap_or_default();
        let (base_url, model) = (base_url.to_utf8(), model.to_utf8());
        let call = Call { base_url: &base_url, model: &model, purpose: &purpose, test_only, success, duration_ms: started.elapsed().as_secs_f64() * 1000.0, data };
        AiUsage::new(&AppSettings::new(&storage.paths).ai_usage_file()).record(&call)
    };
    let mut result = match &answer {
        Err(message) if regex!("timeout", "i").find(&message.to_utf8()).is_some() => refuse("AI 请求超时，请减少粘贴内容后重试，或稍后再试。"),
        Err(message) => refuse(&format!("AI 请求失败：{message}")),
        Ok(answer) if success => {
            let mut result = answer.data.as_obj().cloned().unwrap_or_default();
            result.set("ok", true);
            result
        }
        Ok(_) => {
            let detail = provider_error.as_ref().and_then(|error| if error.as_str().is_some() { Some(error) } else { error.get("message") });
            let fallback = if status_ok { "AI 接口没有返回有效的聊天内容，请检查 Base URL 和模型。".into() } else { format!("AI 接口 HTTP {status}") };
            let message = detail.or_none().or_else(|| part("message").or_none()).cloned().unwrap_or_else(|| fallback.into());
            obj! { "ok" => false, "status" => if status_ok { 502 } else { status }, "message" => message }
        }
    };
    if recorded.is_err() {
        result.set("accountingWarning", "本次 AI 费用记录失败，请检查设置中的费用记录。");
    }
    result
}

/// The test button of the settings page.
pub fn check(storage: &SharedStorage) -> Obj {
    let off = |message: &str| obj! { "ok" => false, "disabled" => true, "label" => "AI", "message" => message };
    {
        let storage = storage.lock();
        let settings = AppSettings::new(&storage.paths);
        if settings.ai().get("enabled") != Some(&"是".into()) {
            return off("AI 识别没有开启");
        }
        if settings.ai_key().is_empty() {
            return off("AI API Key 未保存");
        }
    }
    let checked_at = date::now_iso();
    let ping = obj! { "role" => "user", "content" => "ping" };
    let result = chat(storage, &obj! { "testOnly" => true, "temperature" => 0, "messages" => vec![ping.into()] });
    let ok = result.get("ok") == Some(&Value::Bool(true));
    let message = if ok { "AI API 可连接".into() } else { result.get("message").or_none().cloned().unwrap_or_else(|| "AI 检测失败".into()) };
    let mut status = obj! { "ok" => ok, "label" => "AI", "checkedAt" => checked_at, "message" => message };
    if let Some(warning) = result.get("accountingWarning").or_none() {
        status.set("accountingWarning", warning);
    }
    status
}
