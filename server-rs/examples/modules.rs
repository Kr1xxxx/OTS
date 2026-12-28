//! Calls single functions of the server for scripts/rust-modules-diff.js, which calls the same ones in Node and compares.
//! Not part of the app. One line of JSON per call on stdin, `["name", argument, …]`; one per answer on stdout,
//! `{"value": …}` or `{"error": "message"}`.
use ots_server::js::{JsStr, Maybe, Value, date, json, number, uri};
use ots_server::{backup_names, node, obj};
use std::io::{Read, Write};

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
}
