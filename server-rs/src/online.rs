//! Everything that talks to the outside: exchange rates, carriers, the AI, the Feishu group, the order sync with 来财.
//! No route here holds the database while it waits for an answer.
use crate::app::query;
use crate::attachments::Attachments;
use crate::carriers::{self, Carriers};
use crate::company_login::CompanyLogin;
use crate::daily_brief::DailyBrief;
use crate::error::{Result, http_error};
use crate::feishu_notify::FeishuNotifier;
use crate::guard::read_json_body;
use crate::http::Body;
use crate::js::{JsStr, Maybe, Obj, Value, date, js_trim, number};
use crate::laicai_sync::{LaicaiSync, Timing};
use crate::rates::{self, BankRate, EcbRates};
use crate::storage::SharedStorage;
use crate::{ai_chat, node, obj};
use std::sync::Arc;
use url::Url;

pub struct Online {
    storage: SharedStorage,
    ecb: Arc<EcbRates>,
    usd: Arc<BankRate>,
    lira: Arc<BankRate>,
    carriers: Carriers,
    feishu: Arc<FeishuNotifier>,
    brief: Arc<DailyBrief>,
    pub sync: Arc<LaicaiSync>,
}

fn with_ok(result: &Obj) -> Obj {
    let mut answer = obj! { "ok" => true };
    result.iter().for_each(|(name, value)| answer.set(name, value));
    answer
}

impl Online {
    pub fn from_env(storage: &SharedStorage, login: &Arc<CompanyLogin>, port: u16, resources_dir: String) -> Online {
        let paths = storage.lock().paths.clone();
        let cache = |name: &str| node::join(&paths.support_dir, name);
        let fetch = rates::fetch_from_env();
        let attachments = || Attachments::new(&paths.attachments_dir, port);
        let feishu = Arc::new(FeishuNotifier::new(storage.clone(), attachments(), resources_dir));
        let brief = {
            let (login, settings, sender) = (login.clone(), feishu.clone(), feishu.clone());
            let can_send = move || login.is_open() && settings.settings().configured;
            DailyBrief::new(paths.daily_brief.clone(), Box::new(can_send), Box::new(move |brief| sender.send_brief(brief)), Box::new(date::now_ms))
        };
        // For the tests: how long after a save the orders go out, and after a failure the next try.
        let timing = match std::env::var("TRADE_LAICAI_SYNC_DELAY_MS") {
            Ok(set) if !set.is_empty() => {
                let delay_ms = number::string_to_number(&set) as i64;
                Timing { delay_ms, retry_ms: vec![delay_ms], ..Timing::default() }
            }
            _ => Timing::default(),
        };
        let sender = login.clone();
        Online {
            storage: storage.clone(),
            ecb: EcbRates::new(cache("exchange-rates-cache.json"), fetch.clone()),
            usd: BankRate::usd(cache("usd-cny-rate-cache.json"), fetch.clone(), date::now_ms),
            lira: BankRate::lira(cache("try-cny-rate-cache.json"), fetch, date::now_ms),
            carriers: Carriers::from_env(storage.clone()),
            brief: Arc::new(brief),
            sync: LaicaiSync::start(storage.clone(), attachments(), timing, Box::new(move |name, options| sender.authorized(name, options))),
            feishu,
        }
    }

    pub fn start(&self) {
        self.brief.start();
        self.sync.resume();
    }

    pub fn route(&self, method: &str, path: &str, url: &Url, body: &mut Body) -> Result<Option<Obj>> {
        let answer = match (method, path) {
            ("GET", "/api/ecb-rates") => with_ok(&self.ecb.query()?),
            ("GET", "/api/usd-cny-rate") => with_ok(&self.usd.query()?),
            ("GET", "/api/try-cny-rate") => with_ok(&self.lira.query()?),
            ("GET", "/api/track") => self.track(&query(url, "number"), &query(url, "carrier"))?,
            ("POST", "/api/ai-chat") => ai_chat::chat(&self.storage, &read_json_body(body, path, false)?),
            ("POST", "/api/api-status") => match read_json_body(body, path, true)?.get("kind") {
                None => self.api_status(""),
                Some(Value::Str(kind)) => self.api_status(&kind.to_utf8()),
                _ => return Err(http_error(400, "kind 必须是文字")),
            },
            ("GET", "/api/laicai-sync") => self.sync.status(&query(url, "order"))?,
            ("POST", "/api/laicai-sync/switch") => match read_json_body(body, path, false)?.get("on") {
                Some(Value::Bool(on)) => self.sync.set_on(*on)?,
                _ => return Err(http_error(400, "开关只能是开或关")),
            },
            ("POST", "/api/laicai-sync/trial") => {
                read_json_body(body, path, true)?;
                self.sync.trial()?
            }
            ("POST", "/api/laicai-sync/answer") => self.sync.answer(&read_json_body(body, path, false)?)?,
            ("POST", "/api/laicai-sync/retry") => self.sync.retry(&read_json_body(body, path, true)?)?,
            ("GET", "/api/order-notification") => self.feishu.order_status(&query(url, "orderId"))?,
            ("POST", "/api/order-notification") => self.feishu.send_order(read_json_body(body, path, false)?.get("orderId"))?,
            ("POST", "/api/feishu-test") => {
                read_json_body(body, path, true)?;
                self.feishu.send_test()
            }
            ("GET", "/api/daily-brief") => self.brief.status(),
            ("POST", "/api/daily-brief") => self.brief.plan(&read_json_body(body, path, false)?)?,
            _ => return Ok(None),
        };
        Ok(Some(answer))
    }

    /// The test buttons of the settings page.
    fn api_status(&self, kind: &str) -> Obj {
        match kind {
            "dhl" => self.carriers.check_dhl(),
            "fedex" => self.carriers.check_fedex(),
            "ai" => ai_chat::check(&self.storage),
            _ => std::thread::scope(|scope| {
                let others = [scope.spawn(|| self.carriers.check_dhl()), scope.spawn(|| self.carriers.check_fedex())];
                let ai = ai_chat::check(&self.storage);
                let results: Vec<Obj> = others.into_iter().map(|other| other.join().unwrap_or_default()).chain([ai]).collect();
                let ok = results.iter().all(|result| result.get("ok").truthy());
                obj! { "ok" => ok, "results" => results.into_iter().map(Value::from).collect::<Vec<_>>() }
            }),
        }
    }

    fn track(&self, number: &str, carrier: &str) -> Result<Obj> {
        // Tracking numbers have thirty-odd characters at most: nothing longer goes to a carrier.
        let too_long = || http_error(400, "运单号太长");
        let number = JsStr::from(number);
        if number.len16() > 80 {
            return Err(too_long());
        }
        let number = carriers::clean_tracking(&number);
        if number.is_empty() {
            return Err(http_error(400, "缺少运单号"));
        }
        if number.len() > 40 {
            return Err(too_long());
        }
        let carrier = match js_trim(carrier).to_lowercase().as_str() {
            "" => carriers::detect_carrier(&number),
            "dhl" => "DHL",
            "fedex" => "FedEx",
            "ups" => "UPS",
            _ => return Err(http_error(400, "承运商只支持 DHL、FedEx、UPS")),
        };
        let found = match carrier {
            "UPS" => Ok(obj! { "ok" => false, "online" => "官网", "status" => "待官网查询", "message" => "UPS 单号已识别，请打开 UPS 官网查询实时轨迹。" }),
            "FedEx" => self.carriers.track_fedex(&number),
            _ => self.carriers.track_dhl(&number),
        };
        let result = found.unwrap_or_else(|trouble| {
            let message = if trouble.message.is_empty() { "物流查询失败，请检查 API 设置".into() } else { trouble.message };
            // The code tells the page to keep the last good result, and to stop asking a carrier that has had enough.
            let mut result = obj! { "ok" => false, "status" => "待 API 查询", "code" => trouble.code, "message" => message };
            if let Some(seconds) = trouble.retry_after {
                result.set("retryAfter", seconds);
            }
            result
        });
        let mut answer = obj! { "carrier" => carrier, "number" => number, "checkedAt" => date::now_iso() };
        result.iter().for_each(|(name, value)| answer.set(name, value));
        Ok(answer)
    }
}
