//! The folder with the pictures of the orders, and who refers to what in it (server.js).
use crate::error::{Error, Result, http_error};
use crate::js::{JsStr, Maybe, Obj, Value, is_js_space, uri};
use crate::tinify::{Image, Outcome, Tinify};
use crate::{node, obj};
use indexmap::IndexSet;
use std::collections::HashSet;
use std::sync::{Mutex, MutexGuard, PoisonError};

/// The files something refers to, in the order they were found.
pub type Refs = IndexSet<String>;

#[derive(Clone)]
pub struct Attachments {
    pub root: String,
}

impl Attachments {
    pub fn new(dir: &str) -> Attachments {
        Attachments { root: node::resolve(dir, "") }
    }

    /// The file behind an address like `/attachments/<order>/<name>`. One that leads out of the folder is refused.
    pub fn target(&self, file_url: &JsStr) -> Result<String> {
        // Only the path counts: the pictures are always this server's.
        let url = uri::join("http://127.0.0.1", &file_url.to_utf8()).ok_or_else(|| Error::new("Invalid URL"))?;
        let unsupported = || http_error(400, "unsupported attachment url");
        let relative = url.path().strip_prefix("/attachments/").and_then(uri::decode_component).ok_or_else(unsupported)?;
        let target = node::resolve(&self.root, &relative.to_utf8());
        if target.starts_with(&format!("{}/", self.root)) { Ok(target) } else { Err(http_error(400, "unsupported attachment path")) }
    }

    /// The files a value refers to, however deep inside: `fileUrl` and `thumbUrl` of any object.
    pub fn collect(&self, value: &Value, refs: &mut Refs) {
        match value {
            Value::Arr(items) => items.iter().for_each(|item| self.collect(item, refs)),
            Value::Obj(object) => self.collect_from(object, refs),
            _ => {}
        }
    }

    pub fn collect_from(&self, object: &Obj, refs: &mut Refs) {
        let urls = ["fileUrl", "thumbUrl"].into_iter().filter_map(|name| object.get(name).or_none());
        refs.extend(urls.filter_map(|url| self.target(&url.to_js_string()).ok()));
        object.values().for_each(|value| self.collect(value, refs));
    }

    /// The files that are the small picture of another one.
    pub fn collect_thumbs(&self, value: &Value, thumbs: &mut HashSet<String>) {
        match value {
            Value::Arr(items) => items.iter().for_each(|item| self.collect_thumbs(item, thumbs)),
            Value::Obj(object) => {
                let small = object.get("thumbUrl").or_none().filter(|small| object.get("fileUrl") != Some(small));
                thumbs.extend(small.and_then(|url| self.target(&url.to_js_string()).ok()));
                object.values().for_each(|value| self.collect_thumbs(value, thumbs));
            }
            _ => {}
        }
    }

    /// Which of these addresses have no file here: the page asks before an import, because a file from another Mac often comes
    /// without its pictures.
    pub fn check(&self, urls: Option<&Value>) -> Result<Obj> {
        let Some(Value::Arr(urls)) = urls else { return Err(http_error(400, "urls 必须是数组")) };
        let is_missing = |url: &&Value| matches!(url, Value::Str(url) if !url.is_empty() && self.target(url).is_ok_and(|target| !node::exists(&target)));
        let missing: Vec<Value> = urls.iter().take(20_000).filter(is_missing).cloned().collect();
        Ok(obj! { "ok" => true, "missing" => missing })
    }

    /// Stores a picture and its small copy. The page has made it smaller already; with a TinyPNG key it is compressed once
    /// more, and the smaller of the two is kept. Waits for the network: nobody may hold the database meanwhile.
    pub fn save(&self, body: &Obj, tinify: &Tinify) -> Result<Obj> {
        let folder = safe_file_part(&body.get("orderId").or_none().map_or("draft".into(), Value::to_js_string));
        let dir = node::join(&self.root, &folder);
        node::mkdir_all(&dir)?;
        let source = parse_image(body.get("data"))?;
        let (image, optimized, fallback, count) = match tinify.optimize(&source) {
            Outcome::Compressed { mime, bytes, count } if bytes.len() < source.bytes.len() => (Image { mime, bytes }, true, false, count),
            Outcome::Compressed { count, .. } => (source, false, false, count),
            Outcome::Kept => (source, false, true, 0.0),
        };
        if image.bytes.len() > 64 * 1024 * 1024 {
            return Err(Error::new("image too large"));
        }
        let given = body.get("fileName").or_none().map_or(Ok("clipboard".into()), path_text)?;
        let base = safe_file_part(&node::stem(&given.to_utf8()).into());
        let name = write_new(&dir, &base, extension_for(&image.mime), &image.bytes)?;

        let mut thumb_name = String::new();
        let mut thumb_size = 0;
        if let Some(data) = body.get("thumbData").or_none() {
            let thumb = parse_image(Some(data))?;
            if thumb.bytes.len() <= 512 * 1024 {
                let mime = body.get("thumbMimeType").or_none().map_or(JsStr::from(&thumb.mime), Value::to_js_string);
                thumb_name = write_new(&dir, &format!("{}-thumb", node::stem(&name)), extension_for(&mime.to_utf8()), &thumb.bytes)?;
                thumb_size = thumb.bytes.len();
            }
        }
        let public = |name: &str| format!("/attachments/{}/{}", uri::encode_component(&folder), uri::encode_component(name));
        let compressed_here = body.get("compressed") == Some(&Value::Bool(true));
        Ok(obj! {
            "ok" => true,
            "name" => node::stem(&name),
            "fileUrl" => public(&name),
            "thumbUrl" => public(if thumb_name.is_empty() { &name } else { &thumb_name }),
            "size" => image.bytes.len(),
            "thumbSize" => thumb_size,
            "optimized" => optimized,
            "optimizer" => if optimized { "TinyPNG" } else if compressed_here { "本机压缩" } else { "本地原图" },
            "compressed" => compressed_here || optimized,
            "fallback" => fallback,
            "compressionCount" => count,
        })
    }
}

/// What `path.parse` takes: a text, and for anything else Node's error.
fn path_text(value: &Value) -> Result<JsStr> {
    let received = match value {
        Value::Str(text) => return Ok(text.clone()),
        Value::Arr(_) => "an instance of Array".into(),
        Value::Obj(_) => "an instance of Object".into(),
        Value::Bool(flag) => format!("type boolean ({flag})"),
        other => format!("type number ({})", other.to_js_string()),
    };
    Err(Error::new(format!("The \"path\" argument must be of type string. Received {received}")))
}

/// A text as part of a file name: plain letters, digits, dots, `_` and `-`; everything else in a row becomes one `-`.
pub fn safe_file_part(value: &JsStr) -> String {
    let decomposed = icu_normalizer::DecomposingNormalizerBorrowed::new_nfkd().normalize(&value.to_utf8()).into_owned();
    let mut name = String::new();
    for c in decomposed.chars() {
        if c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-') {
            name.push(c);
        } else if !name.ends_with('\0') {
            name.push('\0');
        }
    }
    let name = name.replace('\0', "-");
    let name = name.trim_matches('-');
    let name = if name.bytes().all(|b| b == b'.') { "" } else { &name[..name.len().min(80)] };
    if name.is_empty() { "file".into() } else { name.into() }
}

fn extension_for(mime: &str) -> &'static str {
    let mime = mime.to_ascii_lowercase();
    let kinds = [("avif", "avif"), ("webp", "webp"), ("png", "png"), ("jpg", "jpg"), ("jpeg", "jpg")];
    kinds.iter().find(|(name, _)| mime.contains(name)).map_or("bin", |(_, extension)| extension)
}

/// Whoever looks whether a picture's name is free and then takes it holds this meanwhile, or two would find the same one free.
pub fn naming() -> MutexGuard<'static, ()> {
    static TURN: Mutex<()> = Mutex::new(());
    TURN.lock().unwrap_or_else(PoisonError::into_inner)
}

/// Writes a picture under the first name that is free.
fn write_new(dir: &str, base: &str, extension: &str, bytes: &[u8]) -> Result<String> {
    let _turn = naming();
    let name = available_file_name(dir, base, extension);
    node::write(&node::join(dir, &name), bytes)?;
    Ok(name)
}

/// `name.png`, or `name-2.png` when that one is there already.
pub fn available_file_name(dir: &str, base: &str, extension: &str) -> String {
    let mut index = 1;
    let mut name = format!("{base}.{extension}");
    while node::exists(&node::join(dir, &name)) {
        index += 1;
        name = format!("{base}-{index}.{extension}");
    }
    name
}

/// `data:image/png;base64,…`. A regular expression would take its time over 60 MB.
fn parse_image(data: Option<&Value>) -> Result<Image> {
    let text = data.text_or_empty();
    let text = text.to_utf8();
    let is_base64 = |c: char| c.is_ascii_alphanumeric() || matches!(c, '+' | '/' | '=') || is_js_space(c);
    let parts = text.split_once(',').and_then(|(head, encoded)| {
        let mime = head.to_ascii_lowercase().strip_prefix("data:")?.strip_suffix(";base64")?.to_string();
        let known = ["image/avif", "image/png", "image/jpg", "image/jpeg", "image/webp"].contains(&mime.as_str());
        (known && !encoded.is_empty() && encoded.chars().all(is_base64)).then(|| Image { mime, bytes: node::from_base64(encoded) })
    });
    parts.ok_or_else(|| http_error(415, "图片格式不支持：只接受 PNG、JPEG、WebP、AVIF 的 data URL"))
}
