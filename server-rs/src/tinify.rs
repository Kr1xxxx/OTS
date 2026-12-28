//! Order images are compressed by TinyPNG before they are stored, when a key is set (TINIFY_API_KEY or
//! secrets/tinypng-api-key). Without a key, or when TinyPNG fails in any way, the image is kept as it came (tinify.js).
use crate::js::{JsStr, Value, js_trim, json, number};
use crate::outbound::{Failure, Options, exchange};
use crate::{node, regex};
use base64::Engine;
use std::time::Duration;
use url::Url;

pub struct Image {
    pub mime: String,
    pub bytes: Vec<u8>,
}

#[derive(Debug, PartialEq)]
pub enum Outcome {
    /// Smaller or not, this is what TinyPNG made of it.
    Compressed { mime: String, bytes: Vec<u8>, count: f64 },
    Kept,
}

pub struct Tinify {
    key_file: String,
    /// TinyPNG's address. Tests point it at a stand-in on 127.0.0.1; anything else must be https.
    endpoint: String,
}

impl Tinify {
    pub fn new(key_file: String, endpoint: String) -> Tinify {
        Tinify { key_file, endpoint }
    }

    pub fn from_env(secrets_dir: &str) -> Tinify {
        let endpoint = std::env::var("TRADE_TINIFY_ENDPOINT").ok().filter(|endpoint| !endpoint.is_empty());
        Tinify::new(node::join(secrets_dir, "tinypng-api-key"), endpoint.unwrap_or_else(|| "https://api.tinify.com/shrink".into()))
    }

    fn key(&self) -> String {
        let set = std::env::var_os("TINIFY_API_KEY").map(|key| key.to_string_lossy().into_owned()).unwrap_or_default();
        if !js_trim(&set).is_empty() {
            return js_trim(&set).into();
        }
        let read = || -> crate::error::Result<String> {
            node::chmod(&self.key_file, 0o600)?;
            Ok(JsStr::from_utf8_lossy(&node::read(&self.key_file)?).trim().to_string())
        };
        read().unwrap_or_default()
    }

    /// The address as one of TinyPNG's own.
    fn own(&self, target: &str) -> Result<Url, Failure> {
        let service = Url::parse(&self.endpoint).ok().filter(|url| url.scheme() == "https" || (url.scheme() == "http" && url.host_str() == Some("127.0.0.1")));
        let target = Url::parse(target).ok().filter(|url| service.is_some_and(|service| url.origin() == service.origin()));
        target.ok_or_else(|| Failure::new("unsupported TinyPNG response URL"))
    }

    pub fn optimize(&self, image: &Image) -> Outcome {
        let key = self.key();
        if key.is_empty() { Outcome::Kept } else { self.compress(image, &key).unwrap_or(Outcome::Kept) }
    }

    fn compress(&self, image: &Image, key: &str) -> Result<Outcome, Failure> {
        let options = Options { timeout: Duration::from_secs(15), deadline: Duration::from_secs(60), ..Options::default() };
        let refused = |why: &str| Err(Failure::new(why));
        let authorization = format!("Basic {}", base64::engine::general_purpose::STANDARD.encode(format!("api:{key}")));
        let headers = vec![("Authorization", authorization), ("Content-Type", image.mime.clone()), ("Content-Length", image.bytes.len().to_string())];
        let shrink = exchange(&self.own(&self.endpoint)?, &Options { method: "POST", headers, body: Some(&image.bytes), max_bytes: 512 * 1024, ..options.clone() })?;
        if shrink.status != 201 {
            return refused("TinyPNG compression rejected");
        }
        let described = json::parse(&JsStr::from_utf8_lossy(&shrink.body)).ok();
        let output = |name: &str| described.as_ref().and_then(|data| data.get("output")?.get(name)).filter(|value| value.truthy()).map(Value::to_js_string);
        let named = |header: Option<&str>, name: &str| header.filter(|text| !text.is_empty()).map(JsStr::from).or_else(|| output(name));
        let result_url = named(shrink.header("location"), "url").unwrap_or_default();
        let result = exchange(&self.own(&result_url.to_utf8())?, &Options { max_bytes: 64 * 1024 * 1024, ..options })?;
        if !(200..300).contains(&result.status) || result.body.is_empty() {
            return refused("TinyPNG result unavailable");
        }
        let mime = named(result.header("content-type"), "type").unwrap_or_else(|| (&image.mime).into());
        let mime = mime.to_utf8().split(';').next().unwrap_or_default().to_lowercase();
        if regex!(r"^image\/(?:avif|png|jpe?g|webp)$").find(&mime).is_none() {
            return refused("TinyPNG returned an unsupported image type");
        }
        let count = shrink.header("compression-count").map_or(0.0, number::string_to_number);
        Ok(Outcome::Compressed { mime, bytes: result.body, count })
    }
}
