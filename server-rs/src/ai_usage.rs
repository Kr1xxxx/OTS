//! What the AI calls cost (ai-usage-store.js). This ledger contains usage metadata only, never prompts, outputs or
//! credentials.
use crate::error::{Error, Result};
use crate::file_store::{atomic_write, read_json};
use crate::js::{JsStr, Maybe, Obj, Value, date, json, number};
use crate::store_fields::Field;
use crate::{node, obj};
use url::Url;

/// Months are counted in Taipei, which has been 8 hours ahead of UTC all year since 1980.
const TAIPEI_AHEAD_MS: i64 = 8 * 3_600_000;

fn finite_cost(value: Field) -> Option<f64> {
    value.and_then(Value::as_num).filter(|cost| cost.is_finite() && *cost >= 0.0)
}

fn tokens(value: Field) -> Option<f64> {
    value.and_then(Value::as_num).filter(|count| number::is_safe_integer(*count) && *count >= 0.0)
}

fn month_in_taipei(ms: i64) -> (i64, i64) {
    let at = date::utc_fields(ms + TAIPEI_AHEAD_MS);
    (at.year, at.month)
}

/// What one call was, for the ledger.
#[derive(Default)]
pub struct Call<'a> {
    pub base_url: &'a str,
    pub model: &'a str,
    pub purpose: &'a str,
    pub test_only: bool,
    pub success: bool,
    pub duration_ms: f64,
    /// The provider's answer.
    pub data: Option<&'a Value>,
}

pub struct AiUsage<'a> {
    file: &'a str,
}

impl<'a> AiUsage<'a> {
    pub fn new(file: &'a str) -> Self {
        AiUsage { file }
    }

    /// The ledger and its lines.
    fn load(&self) -> Result<(Obj, Vec<Value>)> {
        if !node::exists(self.file) {
            return Ok((obj! { "version" => 1, "startedAt" => Value::Null, "records" => Vec::new() }, Vec::new()));
        }
        let invalid = || Error::new("AI usage ledger is invalid");
        let Value::Obj(data) = read_json(self.file)? else { return Err(invalid()) };
        let whole = |row: &Value| row.get("id").is_some_and(|id| id.as_str().is_some()) && (row.get("costUsd") == Some(&Value::Null) || finite_cost(row.get("costUsd")).is_some());
        let records = data.get("records").and_then(Value::as_arr).filter(|records| data.get("version") == Some(&Value::Num(1.0)) && records.iter().all(whole));
        let records = records.ok_or_else(invalid)?.to_vec();
        Ok((data, records))
    }

    pub fn record(&self, call: &Call) -> Result<()> {
        let (mut data, mut records) = self.load()?;
        let endpoint_host = Url::parse(call.base_url).ok().and_then(|url| url.host_str().map(String::from)).unwrap_or_default();
        let answered = |name: &str| call.data.and_then(|data| data.get(name));
        let generation_id = answered("id").and_then(Value::as_str).map(|id| id.head(200)).unwrap_or_default();
        let same = |row: &Value, name: &str, text: &JsStr| row.get(name).and_then(Value::as_str) == Some(text);
        let host = JsStr::from(&endpoint_host);
        if !generation_id.is_empty() && records.iter().any(|row| same(row, "generationId", &generation_id) && same(row, "endpointHost", &host)) {
            return Ok(());
        }
        let time = date::now_iso();
        let used = |name: &str| answered("usage").and_then(|usage| usage.get(name));
        let model = answered("model").or_none().map_or_else(|| call.model.into(), Value::to_js_string);
        let purpose = match call.purpose {
            _ if call.test_only => "test",
            "test" => "test",
            "customer" => "customer",
            "order" => "order",
            _ => "recognition",
        };
        records.push(Value::Obj(obj! {
            "id" => node::random_uuid(),
            "time" => &time,
            "endpointHost" => host,
            "generationId" => generation_id,
            "model" => model.head(160),
            "purpose" => purpose,
            "status" => if call.success { "success" } else { "failed" },
            "durationMs" => number::round(call.duration_ms).max(0.0),
            "costUsd" => finite_cost(used("cost")).filter(|_| endpoint_host == "openrouter.ai"),
            "promptTokens" => tokens(used("prompt_tokens")),
            "completionTokens" => tokens(used("completion_tokens")),
        }));
        if !data.get("startedAt").truthy() {
            data.set("startedAt", time);
        }
        data.set("records", records);
        atomic_write(self.file, json::stringify_obj(&data).as_bytes())
    }

    /// page: as it came in the address. An empty model or host means all.
    pub fn read(&self, page: &str, model: &str, endpoint_host: &str) -> Result<Obj> {
        const PAGE_SIZE: usize = 20;
        let (_, records) = self.load()?;
        let month = month_in_taipei(date::now_ms());
        let summarize = |rows: &[&Value]| -> Result<Obj> {
            let sum = |rows: &mut dyn Iterator<Item = &&Value>| {
                let total = rows.fold(0.0, |total, row| total + row.get("costUsd").and_then(Value::as_num).unwrap_or(0.0));
                number::string_to_number(&number::to_fixed(total, 12))
            };
            let mut this_month = Vec::new();
            for row in rows {
                let at = match row.get("time") {
                    Some(Value::Str(text)) => date::parse(&text.to_utf8()),
                    Some(Value::Num(ms)) => Some(*ms as i64),
                    _ => None,
                };
                if month_in_taipei(at.ok_or_else(|| Error::new("Invalid time value"))?) == month {
                    this_month.push(*row);
                }
            }
            Ok(obj! {
                "startedAt" => rows.first().and_then(|row| row.get("time")).or_none(),
                "totalCostUsd" => sum(&mut rows.iter()),
                "monthCostUsd" => sum(&mut this_month.iter()),
                "totalCalls" => rows.len(),
                "unknownCostCalls" => rows.iter().filter(|row| row.get("costUsd") == Some(&Value::Null)).count(),
            })
        };
        let mut groups: Vec<Vec<&Value>> = Vec::new();
        for row in &records {
            let same = |group: &&mut Vec<&Value>| ["endpointHost", "model"].iter().all(|name| group[0].get(name) == row.get(name));
            match groups.iter_mut().find(same) {
                Some(group) => group.push(row),
                None => groups.push(vec![row]),
            }
        }
        let mut models = Vec::new();
        for rows in &groups {
            let mut group = Obj::new();
            for name in ["endpointHost", "model"] {
                if let Some(value) = rows[0].get(name) {
                    group.set(name, value);
                }
            }
            for (name, value) in summarize(rows)?.iter() {
                group.set(name, value);
            }
            models.push(Value::Obj(group));
        }
        let wanted = |row: &Value, name: &str, text: &str| text.is_empty() || row.get(name).and_then(Value::as_str).is_some_and(|value| *value == *text);
        let selected: Vec<&Value> = records.iter().filter(|row| wanted(row, "model", model) && wanted(row, "endpointHost", endpoint_host)).collect();
        let pages = selected.len().div_ceil(PAGE_SIZE).max(1);
        let asked = number::parse_int(page);
        let page = if asked >= 1.0 { asked.min(pages as f64) as usize } else { 1 };
        let mut answer = summarize(&selected)?;
        answer.set("models", models);
        answer.set("page", page);
        answer.set("pages", pages);
        let shown = selected.iter().rev().skip((page - 1) * PAGE_SIZE).take(PAGE_SIZE);
        answer.set("records", shown.map(|row| (*row).clone()).collect::<Vec<_>>());
        Ok(answer)
    }
}
