//! `encodeURIComponent`, `decodeURIComponent` and `new URL(address, base)`.
use super::JsStr;
use std::borrow::Cow;
use url::Url;

/// `new URL(address, base)`. The `url` crate refuses an address of three slashes or more; the standard, and Node, read them as two.
pub fn join(base: &str, address: &str) -> Option<Url> {
    let seen = |c: &char| !matches!(c, '\t' | '\n' | '\r');
    let slash = |c: &char| matches!(c, '/' | '\\');
    let start = address.trim_start_matches(|c| c <= ' ');
    let address: Cow<str> = if start.chars().filter(seen).take_while(slash).count() > 2 {
        format!("//{}", start.chars().filter(seen).skip_while(slash).collect::<String>()).into()
    } else {
        address.into()
    };
    Url::parse(base).ok()?.join(&address).ok()
}

pub fn encode_component(text: &str) -> String {
    let mut out = String::new();
    for byte in text.bytes() {
        if byte.is_ascii_alphanumeric() || b"-_.!~*'()".contains(&byte) {
            out.push(byte as char);
        } else {
            out.push_str(&format!("%{byte:02X}"));
        }
    }
    out
}

/// `None` where JavaScript throws "URI malformed": a `%` without two hex digits, or bytes that are not UTF-8.
pub fn decode_component(text: &str) -> Option<JsStr> {
    let bytes = text.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut at = 0;
    while at < bytes.len() {
        if bytes[at] == b'%' {
            let hex = |i: usize| (*bytes.get(i)? as char).to_digit(16);
            out.push((hex(at + 1)? << 4 | hex(at + 2)?) as u8);
            at += 3;
        } else {
            out.push(bytes[at]);
            at += 1;
        }
    }
    String::from_utf8(out).ok().map(JsStr::from)
}
