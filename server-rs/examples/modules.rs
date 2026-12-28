//! Calls single functions of the server for scripts/rust-modules-diff.js, which calls the same ones in Node and compares.
//! Not part of the app. One line of JSON per call on stdin, `["name", argument, …]`; one per answer on stdout,
//! `{"value": …}` or `{"error": "message"}`.
use ots_server::js::{JsStr, Maybe, Value, date, json, number, uri};
use ots_server::storage::Paths;
use ots_server::outbound::Failure;
use ots_server::rates::{self, Quote};
use ots_server::{
    ai_chat, app_settings, attachment_cleanup, attachments, backup_names, carriers, customer_ids, export, feishu_notify, feishu_settings, laicai_sync, lark_cli, node, obj, state, state_diff, store_fields,
};
use std::io::{Read, Write};
use std::sync::LazyLock;
use url::Url;

static FOLDER: LazyLock<String> = LazyLock::new(|| {
    let folder = node::join(std::env::temp_dir().to_str().expect("a folder with a readable name"), &format!("rust-modules-{}", node::random_uuid()));
    node::mkdir_all(&node::join(&folder, "secrets")).expect("a temporary folder");
    folder
});

/// One settings file with this text, read by the module that owns it.
fn read_settings(file: &str, text: &JsStr) -> Result<Value, JsStr> {
    let paths = Paths::new(&FOLDER, "/nowhere");
    let settings = app_settings::AppSettings::new(&paths);
    let path = node::join(&FOLDER, file);
    std::fs::write(&path, text.to_utf8().as_bytes()).expect("a settings file");
    let read = match file {
        "ai-settings.json" => settings.ai(),
        "tracking-settings.json" => settings.tracking(),
        "pi-settings.json" => settings.pi().map_err(|error| error.message)?,
        _ => {
            let read = feishu_settings::read(&path);
            obj! {
                "profile" => read.profile, "chatName" => read.chat_name, "chatId" => read.chat_id, "cliPath" => read.cli_path,
                "configured" => read.configured, "state" => read.state, "reason" => read.reason,
            }
        }
    };
    Ok(read.into())
}

fn checked(source: &JsStr, limits: &app_settings::Limits) -> Result<Value, JsStr> {
    let body = json::parse(source).map_err(|error| error.0)?;
    app_settings::check_fields(body.as_obj().expect("an object"), limits).map_err(|error| error.message)?;
    Ok(true.into())
}

fn quote(read: fn(&str) -> Result<Quote, String>, text: &JsStr) -> Result<Value, JsStr> {
    let quote = read(&text.to_utf8()).map_err(JsStr::from)?;
    Ok(obj! { "rate" => quote.rate, "publishedAt" => quote.published_at }.into())
}

fn call(name: &str, args: &[Value]) -> Result<Value, JsStr> {
    let text = |index: usize| args[index].to_js_string();
    let num = |index: usize| args[index].to_number();
    let int = |index: usize| args[index].to_number() as i64;
    let path = |index: usize| text(index).to_utf8().into_owned();
    Ok(match name {
        "json" => json::stringify(&json::parse(&text(0)).map_err(|error| error.0)?).into(),
        "jsonPretty" => json::stringify_pretty(&json::parse(&text(0)).map_err(|error| error.0)?).into(),
        "jsonDepth" => json::parse_with_depth(&text(0)).map_err(|error| error.0)?.depth.into(),
        "numberToString" => number::number_to_string(num(0)).into(),
        "toFixed" => number::to_fixed(num(0), num(1) as usize).into(),
        "round" => number::round(num(0)).into(),
        "toNumber" => number::number_to_string(num(0)).into(),
        "toString" => text(0).into(),
        "truthy" => Some(&args[0]).truthy().into(),
        "length" => text(0).len16().into(),
        "slice" => text(0).slice(num(1) as isize, num(2) as isize).into(),
        "trim" => text(0).trim().into(),
        "lower" => text(0).to_lower().into(),
        "upper" => text(0).to_upper().into(),
        "utf8" => text(0).to_utf8().into_owned().into(),
        "concat" => {
            let mut joined = text(0);
            joined.push(&text(1));
            joined.into()
        }
        "sort" => {
            let mut items: Vec<JsStr> = args.iter().map(Value::to_js_string).collect();
            items.sort();
            items.into_iter().map(Value::from).collect::<Vec<_>>().into()
        }
        "encode" => uri::encode_component(&text(0).to_utf8()).into(),
        "decode" => uri::decode_component(&text(0).to_utf8()).ok_or("URI malformed")?.into(),
        "iso" => date::iso_string(int(0)).into(),
        "localFields" => {
            let at = date::local_fields(int(0));
            vec![at.year.into(), at.month.into(), at.day.into(), at.hour.into(), at.minute.into(), at.second.into(), at.weekday.into()].into()
        }
        "localTime" => date::local_time(int(0), int(1), int(2), int(3), int(4), int(5)).into(),
        "normalize" => node::normalize(&path(0)).into(),
        "join" => node::join(&path(0), &path(1)).into(),
        "resolve" => node::resolve(&format!("/{}", path(0)), &path(1)).into(),
        "dirname" => node::dirname(&path(0)).into(),
        "basename" => node::basename(&path(0)).into(),
        "extname" => node::extname(&path(0)).into(),
        "backupName" => match backup_names::parse(&path(0)) {
            Some(found) => vec![found.at.into(), found.tag.into(), found.reason.into()].into(),
            None => Value::Null,
        },
        "parseInt" => number::number_to_string(number::parse_int(&path(0))).into(),
        "bounded" => {
            let read = if args[2].truthy() { store_fields::bounded } else { store_fields::optional };
            read(Some(&args[0]), "名称", num(1) as usize).map_err(|error| error.message)?.into()
        }
        "decimal" => number::number_to_string(store_fields::decimal(Some(&args[0]))).into(),
        "addMonths" => store_fields::add_months(&path(0), int(1), int(2)).into(),
        "validDate" => store_fields::valid_date(&path(0)).into(),
        "storedTime" => date::parse(&path(0)).is_some_and(|at| path(0).len() == 24 && date::iso_string(at) == path(0)).into(),
        "aiFields" => checked(&text(0), app_settings::AI_LIMITS)?,
        "trackingFields" => checked(&text(0), app_settings::TRACKING_LIMITS)?,
        "piFields" => checked(&text(0), app_settings::PI_LIMITS)?,
        "runTimes" => app_settings::check_run_times(Some(&args[0])).map(|()| true.into()).map_err(|error| error.message)?,
        "maskSecret" => app_settings::mask_secret(&Some(&args[0]).text_or_empty()).into(),
        "aiSettings" => read_settings("ai-settings.json", &text(0))?,
        "trackingSettings" => read_settings("tracking-settings.json", &text(0))?,
        "piSettings" => read_settings("pi-settings.json", &text(0))?,
        "feishuSettings" => read_settings("feishu-settings.json", &text(0))?,
        "ecbHistory" => rates::parse_ecb_history(&path(0)).into(),
        "bocUsd" => quote(rates::parse_boc_usd, &text(0))?,
        "bocTry" => quote(rates::parse_boc_try, &text(0))?,
        "icbcUsd" => quote(rates::parse_icbc_usd, &text(0))?,
        "ecbTry" => quote(rates::parse_ecb_try, &text(0))?,
        "publishedAt" => rates::normalize_published_at(&path(0)).into(),
        "decodeHtml" => {
            let bytes: Vec<u8> = args[0].as_arr().expect("bytes").iter().map(|byte| byte.to_number() as u8).collect();
            rates::decode_html(&bytes).into()
        }
        "cleanTracking" => carriers::clean_tracking(&text(0)).into(),
        "detectCarrier" => carriers::detect_carrier(&path(0)).into(),
        "standardStatus" => carriers::standard_status(&text(0)).into(),
        "dhl" => vec![carriers::status_from_dhl(Some(&args[0])).into(), carriers::dhl_events(Some(&args[0])).into()].into(),
        "fedex" => vec![carriers::status_from_fedex(Some(&args[0])).into(), carriers::fedex_events(Some(&args[0])).into()].into(),
        "carrierTrouble" => {
            let failure = Failure {
                message: text(1),
                timeout: args[4].truthy(),
                status: args[2].as_num().map(|status| status as u16),
                retry_after: args[3].as_num(),
            };
            let trouble = carriers::trouble(&path(0), &failure);
            vec![trouble.code.into(), trouble.message.into(), trouble.retry_after.map_or(Value::Null, Value::from)].into()
        }
        "aiEndpoint" => ai_chat::endpoint(&text(0)).into(),
        "aiRequest" => {
            let (settings, body) = (args[0].as_obj().expect("the settings"), args[1].as_obj().expect("a body"));
            let messages = ai_chat::bounded(body.get("messages"))?;
            let url = Url::parse(&settings.get("baseUrl").text_or_empty().to_utf8()).expect("an address");
            ai_chat::request_body(settings, url.host_str().expect("a host"), messages, body.get("temperature"), body.get("testOnly").truthy()).into()
        }
        "escapeMarkdown" => feishu_notify::escape_markdown(Some(&args[0])).into(),
        "messageAmount" => feishu_notify::amount(args[0].as_obj().expect("an order")).into(),
        "larkResult" => lark_cli::parse_result(&text(0)).map_or(Value::Null, Value::from),
        "larkFailure" => lark_cli::classify(args[0].as_obj(), &text(1)).into(),
        "orderPayload" => laicai_sync::order_payload(args[0].as_obj().expect("an order"), args[1].as_obj().expect("a profile")).into(),
        "isDemoOrder" => laicai_sync::is_demo_order(args[0].as_obj().expect("an order")).into(),
        "fillIds" => {
            let mut data = args[0].as_obj().expect("data").clone();
            let mut number = 0;
            let mut new_id = || {
                number += 1;
                format!("cust-{number}")
            };
            let counts = customer_ids::fill_with(&mut data, &mut new_id);
            vec![counts.profiles.into(), counts.orders.into(), data.into()].into()
        }
        "renames" => {
            let renames = customer_ids::renames_by_id(args[0].as_obj().expect("profiles"), args[1].as_obj().expect("profiles"));
            renames.into_iter().map(|(from, to)| obj! { "from" => from, "to" => to }.into()).collect::<Vec<Value>>().into()
        }
        "diffStates" => {
            let (current, next) = (args[0].as_obj().expect("data"), args[1].as_obj().expect("data"));
            vec![state_diff::payload_counts(current).into(), state_diff::diff_states(current, next).into()].into()
        }
        "toRotate" => {
            let names: Vec<String> = Some(&args[0]).items().iter().map(|name| name.to_js_string().to_utf8().into_owned()).collect();
            backup_names::to_rotate(&names, int(1), &path(2)).into_iter().map(Value::from).collect::<Vec<_>>().into()
        }
        "replacedOriginals" => {
            let (current, backup) = (Some(&args[0]).items(), Some(&args[1]).items());
            let successors = attachment_cleanup::compressed_successors(current.iter());
            let in_use = |url: &JsStr| current.iter().flat_map(|order| order.get("attachments").items()).any(|item| ["fileUrl", "thumbUrl"].iter().any(|key| item.get(key).and_then(Value::as_str) == Some(url)));
            attachment_cleanup::replaced_originals(&successors, backup.iter()).into_iter().filter(|url| !in_use(url)).map(Value::from).collect::<Vec<_>>().into()
        }
        "normalizeState" => {
            let mut payload = state::normalize(args[0].clone()).map_err(|error| error.message)?;
            Value::from(std::mem::take(&mut payload.data))
        }
        "safeFilePart" => attachments::safe_file_part(&text(0)).into(),
        "attachmentTarget" => attachments::Attachments::new("/data/attachments").target(&text(0)).unwrap_or_else(|_| "refused".into()).into(),
        "safeExportName" => export::safe_export_name(&text(0)).map_err(|error| error.message)?.into(),
        "fromBase64" => node::from_base64(&path(0)).into_iter().map(|byte| Value::from(f64::from(byte))).collect::<Vec<_>>().into(),
        "relative" => node::relative(&format!("/{}", path(0)), &format!("/{}", path(1))).into(),
        _ => return Err(format!("unknown function {name}").into()),
    })
}

fn main() {
    let mut input = String::new();
    std::io::stdin().read_to_string(&mut input).expect("calls on stdin");
    let mut out = std::io::BufWriter::new(std::io::stdout());
    for line in input.lines() {
        let request = json::parse(&line.into()).expect("a call is one line of JSON");
        let request = request.as_arr().expect("a call is an array");
        let answer = match call(&request[0].to_js_string().to_utf8(), &request[1..]) {
            Ok(value) => obj! { "value" => value },
            Err(message) => obj! { "error" => message },
        };
        writeln!(out, "{}", json::stringify_obj(&answer)).expect("stdout");
    }
    if let Some(folder) = LazyLock::get(&FOLDER) {
        let _ = std::fs::remove_dir_all(folder);
    }
}
