//! The folder with the pictures of the orders (server.js).
use crate::error::{Result, http_error};
use crate::js::{JsStr, uri};
use crate::node;
use url::Url;

#[derive(Clone)]
pub struct Attachments {
    root: String,
    port: u16,
}

impl Attachments {
    pub fn new(dir: &str, port: u16) -> Attachments {
        Attachments { root: node::resolve(dir, ""), port }
    }

    /// The file behind an address like `/attachments/<order>/<name>`. One that leads out of the folder is refused.
    pub fn target(&self, file_url: &JsStr) -> Result<String> {
        let url = Url::parse(&format!("http://127.0.0.1:{}", self.port)).and_then(|base| base.join(&file_url.to_utf8()));
        let url = url.map_err(|_| crate::error::Error::new("Invalid URL"))?;
        let unsupported = || http_error(400, "unsupported attachment url");
        let relative = url.path().strip_prefix("/attachments/").and_then(uri::decode_component).ok_or_else(unsupported)?;
        let target = node::resolve(&self.root, &relative.to_utf8());
        if target.starts_with(&format!("{}/", self.root)) { Ok(target) } else { Err(http_error(400, "unsupported attachment path")) }
    }
}
